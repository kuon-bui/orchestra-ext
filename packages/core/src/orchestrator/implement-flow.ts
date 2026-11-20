import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type {
  ConfigV1,
  ModelPins,
  ModelSource,
  ReportV1,
  ReviewV1,
  RunKind,
  SubtaskRecord,
  TaskDetail,
} from '@orchestra/protocol';
import type { AgentRegistry } from '../agents/registry.ts';
import type { Logger } from '../util/log.ts';
import { WorktreeResetError } from '../workspace/workspace-manager.ts';
import type { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { TASK_FILE } from './context-builder.ts';
import type { DependencySummary, buildTaskFile } from './context-builder.ts';
import { NO_RETRIES, classifyFailure, nextStep } from './failure-policy.ts';
import type { RetryCounters } from './failure-policy.ts';
import type { ModelSelector } from './model-selector.ts';
import { MERGE_CONFLICT_PROMPT, buildPrompt } from './prompts.ts';
import { RESULT_FILE, buildCorrectionPrompt, extractResult } from './result-extractor.ts';
import { runTimeouts } from './run-manager.ts';
import type { RunHandle, RunManager } from './run-manager.ts';
import type { RunOutcome } from './run-outcome.ts';
import { TERMINAL_TASK_STATES } from './state-machine.ts';
import type { TaskService } from './task-service.ts';

export type ImplementFlowDeps = {
  taskService: Pick<TaskService, 'getTask' | 'updateSubtask'>;
  runManager: Pick<RunManager, 'start'>;
  workspace: Pick<
    WorkspaceManager,
    'createWorktree' | 'commitAll' | 'saveUncommitted' | 'mergeBase' | 'beginMerge' | 'unresolvedConflicts'
  >;
  contextBuilder: { buildTaskFile: typeof buildTaskFile };
  config: () => ConfigV1;
  selector?: ModelSelector;
  registry?: Pick<AgentRegistry, 'config' | 'models'>;
  taskModels?: (taskId: string) => ModelPins | undefined;
  /** Whether the main repo still matches the snapshot taken when the task started. */
  mainRepoUnchanged: (taskId: string) => Promise<boolean>;
  /** True for a run the engine cancelled because the task paused: the flow is interrupted, not failed. */
  cancelledByPause?: (runId: string) => boolean;
  sleep: (ms: number) => Promise<void>;
  rateLimitDelaysMs?: readonly number[];
  logger?: Logger;
};

/** Uncommitted changes of a failed run, kept as a commit under `ref` (never in the user's stash list). */
export type SavedChanges = { runId: string; ref: string; commit: string };

export type ImplementFlowInput = {
  taskId: string;
  subtaskId: string;
  agentId: string;
  /**
   * The subtask comes back from a merge conflict (Task 18): a `fix` run even in review round 0, which resolves
   * the conflicts of merging the integration branch into the subtask's branch. `conflicts` are the paths the
   * merge check reported; `round` counts the conflict fixes of the subtask so far, this one included.
   */
  conflictFix?: { conflicts: string[]; round: number };
};

/** How one agent's attempt at a subtask ended; the Engine applies the state changes. */
export type FlowEnd =
  | { kind: 'reported'; report: ReportV1; runId: string }
  | { kind: 'reassign'; reason: 'timed_out' | 'rate_limited' | 'model_unavailable' }
  | { kind: 'failed'; reason: string }
  | { kind: 'not_authenticated' }
  /** The agent could not be started at all (not installed, spawn failed). */
  | { kind: 'unavailable'; detail: string }
  /** The task left `running`; no further run was started. */
  | { kind: 'interrupted' }
  | { kind: 'main_repo_modified' }
  /** A conflict fix left conflict markers in these files twice; nothing of it was committed. */
  | { kind: 'unresolved_conflicts'; files: string[] };

/** Keeps the reason stored with a failed subtask readable. */
const MAX_REASON_ERRORS = 5;

/**
 * One agent's attempt at one subtask (spec section 8, step "Thực thi", and the section 13 error table):
 * the implement (or fix) run, then on the same agent and in the same worktree a correction run for a
 * report that fails `report.v1`, a retry after a crash, or retries after rate-limit waits. Every run
 * that succeeds is committed; every run that fails has its uncommitted changes saved under `refs/orchestra/stash/<runId>`, so the
 * next run starts from the last commit.
 */
export class ImplementFlow {
  private readonly deps: ImplementFlowDeps;
  private readonly input: ImplementFlowInput;
  private readonly taskId: string;
  private worktree = '';
  private kind: RunKind = 'implement';
  private current: RunHandle | undefined;
  private counters: RetryCounters = NO_RETRIES;
  /** The model and source of the run in flight; no model when the agent's own default is used. */
  private currentModel: string | undefined;
  private currentModelSource: ModelSource = 'default';
  /** Models of this flow's runs that failed (and were switched away from), and the run to credit the switch to. */
  private readonly failedModels: string[] = [];
  private fallbackFrom: string | undefined;
  /** Errors of the invalid report the next run must correct; set once at most. */
  private correction: string[] | undefined;
  /** What the failed runs of this flow left uncommitted, oldest first. */
  readonly savedChanges: SavedChanges[] = [];
  private corrected = false;
  /** Conflicted paths of the merge begun for a conflict fix. */
  private conflicts: string[] = [];
  /** The integration commit the conflict fix merges; it becomes the base commit once the merge is committed. */
  private mergingTip: string | undefined;
  /** Files a conflict-fix run left with markers; the one retry is told about them. */
  private unresolved: string[] | undefined;

  constructor(deps: ImplementFlowDeps, input: ImplementFlowInput) {
    this.deps = deps;
    this.input = input;
    this.taskId = input.taskId;
  }

  /**
   * Prepares the worktree and starts the first run; when this resolves the run row exists. Throws only
   * before a run was started, including when the task is no longer `running`.
   */
  async start(): Promise<void> {
    const detail = this.deps.taskService.getTask(this.taskId);
    const subtask = this.subtask(detail);
    this.kind = subtask.reviewRound > 0 || this.input.conflictFix ? 'fix' : 'implement';
    this.worktree = await this.ensureWorktree(detail, subtask);
    if (this.input.conflictFix) await this.beginConflictMerge();
    this.current = this.startRun();
  }

  /** Waits for the runs to end and decides what comes next. Never throws. */
  async finish(): Promise<FlowEnd> {
    try {
      for (;;) {
        const handle = this.current;
        if (!handle) throw new Error('the flow was not started');
        const outcome = await handle.done;
        const end = await this.afterRun(handle.runId, outcome);
        if (end) return end;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger?.error('implement flow failed', { subtaskId: this.input.subtaskId, error: message });
      return { kind: 'failed', reason: `orchestrator_error: ${message}` };
    }
  }

  /** Returns how the flow ends, or undefined after starting the next run. */
  private async afterRun(runId: string, outcome: RunOutcome): Promise<FlowEnd | undefined> {
    const { taskService, workspace } = this.deps;
    if (TERMINAL_TASK_STATES.includes(taskService.getTask(this.taskId).task.state)) {
      return { kind: 'interrupted' };
    }
    if (!(await this.mainRepoUnchanged())) return { kind: 'main_repo_modified' };

    if (outcome.state === 'succeeded') {
      if (this.input.conflictFix) {
        const unresolved = await workspace.unresolvedConflicts(this.worktree, this.conflicts);
        if (unresolved.length > 0) return this.unresolvedConflicts(runId, unresolved);
      }
      const subtask = this.subtask(taskService.getTask(this.taskId));
      const commit = await workspace.commitAll(
        this.worktree,
        `[orchestra] ${subtask.key}: ${subtask.title} (${this.input.agentId})`,
      );
      if (commit) await taskService.updateSubtask(subtask.id, { headCommit: commit });
      if (this.input.conflictFix) await this.recordMergedBase();
      const extracted = extractResult(this.worktree, outcome.finalText, 'report.v1');
      if (extracted.ok) {
        await taskService.updateSubtask(subtask.id, { report: extracted.value });
        return { kind: 'reported', report: extracted.value, runId };
      }
      // Spec section 8: one correction, then the run counts as failed.
      if (this.corrected) return { kind: 'failed', reason: `invalid_report: ${summarise(extracted.errors)}` };
      this.corrected = true;
      this.correction = extracted.errors;
      return this.next(0);
    }

    const unsaved = await this.saveChanges(runId);
    // Whoever runs next (a retry, another agent, a resume) would commit the failed run's partial files.
    if (unsaved) return { kind: 'failed', reason: `workspace_dirty: ${unsaved}` };
    // A budget pause cut the run short: the subtask runs again after the resume, even if the resume came
    // before this outcome was looked at (the task is then running again).
    if (outcome.state === 'cancelled' && this.deps.cancelledByPause?.(runId)) return { kind: 'interrupted' };
    const failure = classifyFailure(outcome);
    const switchKey = { taskId: this.taskId, subtaskId: this.input.subtaskId, kind: this.kind };
    const { selector, registry } = this.deps;
    const detail = taskService.getTask(this.taskId);
    const subtask = this.subtask(detail);
    const plan = detail.plans.find((p) => p.id === subtask.planId);
    const agentCfg = registry?.config(this.input.agentId);
    const failedModel =
      this.currentModel ??
      detail.runs.find((r) => r.id === runId)?.model ??
      agentCfg?.model ??
      undefined;
    selector?.noteFailure(failure, this.input.agentId, failedModel);
    const nextExclude =
      failedModel && !this.failedModels.includes(failedModel)
        ? [...this.failedModels, failedModel]
        : this.failedModels;
    const hasSwitchTarget =
      selector !== undefined &&
      agentCfg !== undefined &&
      this.selectModelSelection(detail, subtask, plan, nextExclude, true).ok;
    const switchAvailable = (selector?.canSwitch(switchKey) ?? false) && hasSwitchTarget;
    const { step, counters } = nextStep(failure, outcome, this.counters, this.deps.rateLimitDelaysMs, {
      modelSource: this.currentModelSource,
      switchAvailable,
    });
    this.counters = counters;
    this.deps.logger?.warn('implement run did not succeed', {
      runId,
      subtaskId: this.input.subtaskId,
      state: outcome.state,
      failure,
      next: step.kind,
    });
    switch (step.kind) {
      case 'switch_model':
        // Not a retry: the counters are untouched and the next run is on another model.
        if (selector) {
          selector.consumeSwitch(switchKey);
          if (failedModel && !this.failedModels.includes(failedModel)) {
            this.failedModels.push(failedModel);
          }
          this.fallbackFrom = runId;
        }
        return this.next(0);
      case 'retry':
        return this.next(step.delayMs);
      case 'reassign':
        return { kind: 'reassign', reason: step.reason };
      case 'fail':
        return { kind: 'failed', reason: step.reason };
      case 'pause':
        return { kind: 'not_authenticated' };
      case 'unavailable':
        return { kind: 'unavailable', detail: step.detail };
    }
  }

  /** Starts the next run after `delayMs`, unless the task stopped running meanwhile. */
  private async next(delayMs: number): Promise<FlowEnd | undefined> {
    if (delayMs > 0) await this.deps.sleep(delayMs);
    if (this.deps.taskService.getTask(this.taskId).task.state !== 'running') return { kind: 'interrupted' };
    // Saving a failed run's changes reset the worktree, which also dropped the merge in progress.
    if (this.input.conflictFix) await this.beginConflictMerge();
    this.current = this.startRun();
    return undefined;
  }

  private selectModelSelection(
    detail: TaskDetail,
    subtask: SubtaskRecord,
    plan: TaskDetail['plans'][number] | undefined,
    exclude: readonly string[],
    forSwitch: boolean,
  ) {
    const { selector, registry } = this.deps;
    const agentId = this.input.agentId;
    const agent = registry?.config(agentId);
    if (!selector || !agent) return { ok: false as const };
    const planSubtask = plan?.body.subtasks.find((s) => s.key === subtask.key);
    // A fix keeps the model of the work it fixes, which is the last successful run of this agent.
    const previous = detail.runs
      .filter(
        (r) =>
          r.subtaskId === subtask.id &&
          r.agentId === agentId &&
          (r.kind === 'implement' || r.kind === 'fix') &&
          r.state === 'succeeded',
      )
      .at(-1);
    const input = {
      kind: this.kind,
      agentId,
      agent,
      available: registry?.models(agentId),
      pins: this.deps.taskModels?.(this.taskId),
      subtask: {
        complexity: planSubtask?.complexity,
        preferredModel: planSubtask?.preferredModel,
        reviewRound: subtask.reviewRound,
      },
      previousModel: previous ? (previous.model ?? null) : undefined,
      previousModelSource: previous?.modelSource,
      escalate: subtask.reviewRound >= 2 || (this.input.conflictFix?.round ?? 0) >= 2,
      exclude,
    };
    return forSwitch ? selector.selectSwitchTarget(input) : selector.select(input);
  }

  /** The model for the next run of this flow (spec sections 4 and 5); the models that failed are left out. */
  private selectModel(
    detail: TaskDetail,
    subtask: SubtaskRecord,
    plan: TaskDetail['plans'][number] | undefined,
  ): { model: string | undefined; modelSource: ModelSource; ignoredPreferredModel?: string } {
    const selection = this.selectModelSelection(detail, subtask, plan, this.failedModels, false);
    if (!selection.ok) return { model: undefined, modelSource: 'default' };
    return {
      model: selection.model ?? undefined,
      modelSource: selection.source,
      ignoredPreferredModel: selection.ignoredPreferredModel,
    };
  }

  /** Writes the task file and starts a run; refuses (throws) unless the task is `running`. */
  private startRun(): RunHandle {
    const { taskService, runManager, contextBuilder } = this.deps;
    const detail = taskService.getTask(this.taskId);
    if (detail.task.state !== 'running') {
      throw new OrchestraError(ErrorCodes.InvalidState, `task ${this.taskId} is ${detail.task.state}`);
    }
    const subtask = this.subtask(detail);
    const plan = detail.plans.find((p) => p.id === subtask.planId);
    const { model, modelSource, ignoredPreferredModel } = this.selectModel(detail, subtask, plan);
    this.currentModel = model;
    this.currentModelSource = modelSource;

    // A result left behind by an earlier run must not be mistaken for this run's answer.
    rmSync(path.join(this.worktree, RESULT_FILE), { force: true });
    writeFileSync(
      path.join(this.worktree, TASK_FILE),
      contextBuilder.buildTaskFile({
        task: detail.task,
        plan,
        subtask,
        depSummaries: dependencySummaries(detail, subtask),
        reviewFeedback:
          this.kind === 'fix' && !this.input.conflictFix ? lastReviewOf(detail, subtask.id) : undefined,
        mergeConflicts: this.input.conflictFix
          ? { branch: detail.task.integrationBranch, files: this.conflicts }
          : undefined,
        runKind: this.kind,
        round: subtask.reviewRound,
      }),
    );
    const prompt = [
      this.input.conflictFix ? MERGE_CONFLICT_PROMPT : buildPrompt(this.kind),
      ...(this.correction ? [buildCorrectionPrompt(this.correction, 'report.v1')] : []),
      ...(this.unresolved
        ? [
            `Your previous attempt left conflict markers in ${this.unresolved.join(', ')} and was not ` +
              'committed. The merge has been started again: resolve every conflict completely this time.',
          ]
        : []),
    ];
    const fallbackFrom = this.fallbackFrom;
    this.fallbackFrom = undefined;

    return runManager.start({
      taskId: this.taskId,
      subtaskId: subtask.id,
      kind: this.kind,
      agentId: this.input.agentId,
      cwd: this.worktree,
      mode: 'edit',
      prompt: prompt.join('\n\n'),
      model,
      modelSource,
      fallbackFrom,
      ignoredPreferredModel,
      timeouts: runTimeouts(this.deps.config()),
    });
  }

  /** The subtask's worktree: reused when it still exists (fix rounds), else made from the integration tip. */
  private async ensureWorktree(detail: TaskDetail, subtask: SubtaskRecord): Promise<string> {
    if (subtask.worktreePath && existsSync(subtask.worktreePath)) return subtask.worktreePath;
    const prefix = this.deps.config().git?.branchPrefix ?? 'orchestra/';
    const worktree = await this.deps.workspace.createWorktree({
      taskId: this.taskId,
      key: subtask.key,
      branch: subtask.branch ?? `${prefix}${this.taskId}-${subtask.key}`,
      // Used only for a new branch; the integration branch's tip already holds every merged dependency.
      startPoint: detail.task.integrationBranch,
    });
    // The branch is at the integration tip when new, else the merge base is where it forked; a worktree is
    // made once per subtask, so a base that is already stored is never overwritten.
    const baseCommit = await this.deps.workspace.mergeBase(detail.task.integrationBranch, 'HEAD', {
      cwd: worktree,
    });
    await this.deps.taskService.updateSubtask(subtask.id, {
      worktreePath: worktree,
      ...(subtask.baseCommit === undefined ? { baseCommit } : {}),
    });
    return worktree;
  }

  /**
   * Merges the integration tip into the subtask's branch without committing, so the run resolves the
   * conflicts and its commit concludes the merge. Harmless when the tip is already merged.
   */
  private async beginConflictMerge(): Promise<void> {
    const detail = this.deps.taskService.getTask(this.taskId);
    const { commit, conflicts } = await this.deps.workspace.beginMerge(
      this.worktree,
      detail.task.integrationBranch,
    );
    this.mergingTip = commit;
    if (conflicts.length > 0 || this.conflicts.length === 0) {
      this.conflicts = conflicts.length > 0 ? conflicts : (this.input.conflictFix?.conflicts ?? []);
    }
  }

  /**
   * Once the merge is committed, the merged tip becomes the subtask's base commit: the next review diffs
   * against it (docs/decisions.md, P1.7). Not before: a merge dropped by a failed run would leave a base that
   * is no ancestor of HEAD, and the review diff would show the integration's changes as reverted.
   */
  private async recordMergedBase(): Promise<void> {
    const tip = this.mergingTip;
    if (tip === undefined) return;
    const base = await this.deps.workspace.mergeBase(tip, 'HEAD', { cwd: this.worktree });
    if (base === tip) await this.deps.taskService.updateSubtask(this.input.subtaskId, { baseCommit: tip });
  }

  /**
   * A conflict-fix run that left conflict markers is never committed: its changes are saved (which also
   * ends the merge) and the run is retried once with the merge begun again; a second such run ends the flow.
   */
  private async unresolvedConflicts(runId: string, files: string[]): Promise<FlowEnd | undefined> {
    this.deps.logger?.warn('conflict fix left conflict markers', {
      subtaskId: this.input.subtaskId,
      runId,
      files,
    });
    const unsaved = await this.saveChanges(runId);
    if (unsaved) return { kind: 'failed', reason: `workspace_dirty: ${unsaved}` };
    if (this.unresolved !== undefined) return { kind: 'unresolved_conflicts', files };
    this.unresolved = files;
    return this.next(0);
  }

  /** Spec section 13: an unreadable status counts as a modification, the guard must not fail open. */
  private async mainRepoUnchanged(): Promise<boolean> {
    try {
      return await this.deps.mainRepoUnchanged(this.taskId);
    } catch (error) {
      this.deps.logger?.error('could not check the main repo', { taskId: this.taskId, error: String(error) });
      return false;
    }
  }

  /**
   * Keeps what the failed run left uncommitted and resets the worktree to its last commit. Returns why
   * that failed (the worktree may still hold the run's changes), or undefined when it is clean.
   */
  private async saveChanges(runId: string): Promise<string | undefined> {
    const ref = `refs/orchestra/stash/${runId}`;
    try {
      const commit = await this.deps.workspace.saveUncommitted(
        this.worktree,
        ref,
        `[orchestra] uncommitted changes of run ${runId}`,
      );
      if (commit) this.savedChanges.push({ runId, ref, commit });
      return undefined;
    } catch (error) {
      if (error instanceof WorktreeResetError) this.savedChanges.push({ runId, ...error.saved });
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger?.error('could not save the changes of a failed run', { runId, error: message });
      return message;
    }
  }

  private subtask(detail: Pick<TaskDetail, 'subtasks'>): SubtaskRecord {
    const found = detail.subtasks.find((s) => s.id === this.input.subtaskId);
    if (!found) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${this.input.subtaskId} not found`);
    return found;
  }
}

/** The latest review of a subtask as feedback for the fix: with the verdict the core applied, not the raw one. */
function lastReviewOf(detail: TaskDetail, subtaskId: string): ReviewV1 | undefined {
  const last = detail.reviews.filter((r) => r.subtaskId === subtaskId).at(-1);
  return last && { ...last.body, verdict: last.verdict };
}

function dependencySummaries(detail: TaskDetail, subtask: SubtaskRecord): DependencySummary[] {
  return subtask.dependsOn.flatMap((id) => {
    const dep = detail.subtasks.find((s) => s.id === id);
    return dep?.report ? [{ key: dep.key, title: dep.title, report: dep.report }] : [];
  });
}

function summarise(errors: string[]): string {
  const shown = errors.slice(0, MAX_REASON_ERRORS).join('; ');
  return errors.length > MAX_REASON_ERRORS
    ? `${shown}; and ${errors.length - MAX_REASON_ERRORS} more`
    : shown;
}
