import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { BriefWarning, ConfigV1, PlanRecord, PlanV1, TaskRecord } from '@orchestra/protocol';
import { autoModelsEnabled, providerOf, tierOf } from '../agents/model-catalog.ts';
import type { AgentRegistry } from '../agents/registry.ts';
import type { Logger } from '../util/log.ts';
import type { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { TASK_FILE } from './context-builder.ts';
import type { AvailableModels, buildTaskFile } from './context-builder.ts';
import { classifyFailure, nextStep, NO_RETRIES, RATE_LIMIT_DELAYS_MS } from './failure-policy.ts';
import type { ModelSelector } from './model-selector.ts';
import { buildPrompt } from './prompts.ts';
import { RESULT_FILE, buildCorrectionPrompt, extractResult } from './result-extractor.ts';
import { runTimeouts } from './run-manager.ts';
import type { RunManager } from './run-manager.ts';
import type { RunOutcome } from './run-outcome.ts';
import type { TaskService } from './task-service.ts';
import { validatePlanSemantics } from './plan-validate.ts';
import type { PlanSemantics } from './plan-validate.ts';

/** Spec section 7: a bad plan is requested again at most twice, so three attempts in all. */
export const MAX_PLAN_ATTEMPTS = 3;

/** Keeps the reason stored with a failed task readable. */
const MAX_REASON_ERRORS = 5;

export type PlannerOptions = {
  taskService: TaskService;
  runManager: Pick<RunManager, 'start'>;
  workspace: Pick<WorkspaceManager, 'createWorktree' | 'removeWorktree' | 'deleteBranch' | 'branchExists'>;
  contextBuilder: { buildTaskFile: typeof buildTaskFile };
  registry: Pick<AgentRegistry, 'config' | 'ids' | 'models'>;
  /** A getter picks up config reloads. */
  config: ConfigV1 | (() => ConfigV1);
  selector?: ModelSelector;
  /**
   * Checked after every planner run; false stops planning (the guard has already failed the task, e.g.
   * because the main repo was modified).
   */
  guard?: (taskId: string) => Promise<boolean>;
  logger?: Logger;
};

type Planned = { ok: true; plan: PlanV1; warnings: PlanSemantics['warnings'] };
type Attempt =
  | Planned
  | {
      ok: false;
      errors: string[];
      /** Whether the agent answered (and should be told what was wrong) rather than failing to run. */
      answered: boolean;
    };

const BRIEF_HEADER = 'Your plan is valid, but some subtask briefs are too vague';

/**
 * Asks the planner to rewrite the vague parts of its subtask briefs (spec 2026-12-01-brief-quality §4.2).
 * Every attempt is a new session, so the plan to rewrite is quoted in full.
 */
export function buildBriefCorrectionPrompt(briefs: BriefWarning[], plan: PlanV1): string {
  return [
    `${BRIEF_HEADER} for the agents that will implement them:`,
    '',
    ...briefs.map((b) => `- ${b.key} ${b.field}${b.text === undefined ? '' : `: "${b.text}"`} (${b.reason})`),
    '',
    'Each subtask goes to a separate agent that sees only the task, the plan and its own subtask, nothing of',
    'what you read. Rewrite the listed fields with the exact names, paths, values and messages involved: give',
    'every subtask the paths it may edit and every acceptance criterion something a reviewer can check in the',
    'code. Keep the rest of the plan as it is.',
    '',
    'Your plan was:',
    '',
    '```json',
    JSON.stringify(plan, null, 2),
    '```',
    '',
    'End your final message with the whole corrected plan as one JSON object in a ```json block conforming to',
    '`orchestra/plan.v1`, with no changes to the repository.',
  ].join('\n');
}

/**
 * Spends at most one plan attempt on sharpening vague briefs: the first valid plan with brief warnings is
 * kept as the fallback and the planner is asked once to rewrite it, unless no attempt is left. A brief
 * warning never fails planning.
 */
class BriefGate {
  private retried = false;
  fallback: Planned | undefined;
  private readonly kept: ReadonlySet<string>;

  /**
   * @param kept keys of subtasks carried over from an approved plan: an amend must not change them (approval
   *   keeps their stored spec anyway), so their warnings never cause a rewrite.
   */
  constructor(kept: ReadonlySet<string> = new Set()) {
    this.kept = kept;
  }

  /** The correction for the next attempt when `planned` should be rewritten; undefined to accept it. */
  check(planned: Planned, round: number): string | undefined {
    const briefs = planned.warnings.briefs.filter((b) => !this.kept.has(b.key));
    if (briefs.length === 0 || this.retried || round >= MAX_PLAN_ATTEMPTS - 1) return undefined;
    this.retried = true;
    this.fallback = planned;
    return buildBriefCorrectionPrompt(briefs, planned.plan);
  }
}

/**
 * Turns a `draft` task into a saved, validated plan (spec sections 7 and 8): runs the planner agent
 * read-only in a throwaway worktree at the task's base commit and asks again, in a new run each time,
 * while the answer is not a valid plan. A task already in `planning` is planned afresh too: resuming a
 * task paused during planning and recovering one after a core restart both call `plan()` again.
 */
export class Planner {
  private readonly options: PlannerOptions;

  constructor(options: PlannerOptions) {
    this.options = options;
  }

  /**
   * Resolves with the task as planning left it: `awaiting_plan_approval`, `running` (auto mode), `failed`,
   * or whatever state someone else moved it to meanwhile. Throws InvalidState unless the task is a
   * `draft` or already `planning`.
   */
  async plan(taskId: string): Promise<TaskRecord> {
    const { taskService } = this.options;
    const current = taskService.getTask(taskId).task;
    if (current.state !== 'draft' && current.state !== 'planning') {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        `task ${taskId} is ${current.state}; only a draft or planning task can be planned`,
      );
    }
    const task = current.state === 'draft' ? await taskService.transitionTask(taskId, 'planning') : current;
    const agentId = task.models?.plan?.agent ?? task.plannerAgent ?? this.config().roles?.planner;
    const fail = (reason: string) => taskService.transitionTask(taskId, 'failed', reason);
    if (!agentId) return fail('planning failed: no planner agent is configured');
    const agent = this.options.registry.config(agentId);
    if (!agent) return fail(`planning failed: planner agent '${agentId}' is not configured`);
    if (agent.untrusted) return fail(`planning failed: planner agent '${agentId}' is untrusted`);
    // Spec §3: a headless agent (reviewers only) never plans, however it was chosen.
    if (!agent.roles.includes('planner')) {
      return fail(`planning failed: agent '${agentId}' does not have the planner role`);
    }

    const worktreeInput = {
      taskId,
      key: 'plan',
      branch: `${this.config().git?.branchPrefix ?? 'orchestra/'}${taskId}-plan`,
      startPoint: task.baseCommit,
    };
    let worktree: string | undefined;
    let planned: Planned | undefined;
    let lastErrors: string[] = [];
    let attempts = 0;
    const briefGate = new BriefGate();
    try {
      worktree = await this.options.workspace.createWorktree(worktreeInput);
      let correction: string | undefined;
      for (let round = 0; round < MAX_PLAN_ATTEMPTS && !planned && this.isPlanning(taskId); round++) {
        attempts++;
        const attempt = await this.attempt(task, agentId, worktree, round, correction);
        if (attempt.ok) {
          correction = briefGate.check(attempt, round);
          if (correction === undefined) planned = attempt;
          else this.logVagueBriefs(taskId, round, attempt);
        } else {
          lastErrors = attempt.errors;
          correction = attempt.answered ? buildCorrectionPrompt(attempt.errors, 'plan.v1') : undefined;
          this.options.logger?.warn('plan attempt failed', { taskId, round, errors: attempt.errors });
        }
      }
    } catch (e) {
      lastErrors = [`planner error: ${e instanceof Error ? e.message : String(e)}`];
    } finally {
      await this.cleanup(worktree, worktreeInput.branch);
    }
    planned ??= briefGate.fallback;

    if (!this.isPlanning(taskId)) {
      // Cancelled, paused or failed by someone else while the agent worked: that decision stands.
      return taskService.getTask(taskId).task;
    }
    if (!planned) return fail(failureReason(attempts, lastErrors));
    try {
      const saved = await taskService.savePlan(taskId, planned.plan, agentId, undefined, planned.warnings);
      const awaiting = await taskService.transitionTask(taskId, 'awaiting_plan_approval', 'plan ready', {
        planVersion: saved.version,
      });
      if (awaiting.mode !== 'auto') return awaiting;
      await taskService.approvePlan(taskId, saved.version);
    } catch (e) {
      // A pause or cancel queued behind the check above wins. Any plan already saved stays proposed
      // and is superseded by the next `plan()` run.
      const isInvalidState = e instanceof OrchestraError && e.code === ErrorCodes.InvalidState;
      if (!isInvalidState || this.isPlanning(taskId)) throw e;
    }
    return taskService.getTask(taskId).task;
  }

  /** Amends an existing plan based on feedback from review request_changes. */
  async amend(taskId: string, feedback: string): Promise<TaskRecord> {
    const { taskService } = this.options;
    const detail = taskService.getTask(taskId);
    const task = detail.task;
    const latestPlan = detail.plans.filter((p) => p.status === 'approved').at(-1);
    if (!latestPlan) {
      throw new OrchestraError(ErrorCodes.InvalidState, `task ${taskId} has no approved plan to amend`);
    }

    const agentId = task.models?.plan?.agent ?? task.plannerAgent ?? this.config().roles?.planner;
    if (!agentId) throw new OrchestraError(ErrorCodes.InvalidState, 'no planner agent configured');
    const agent = this.options.registry.config(agentId);
    if (!agent || agent.untrusted) {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        `planner agent '${agentId}' is unavailable or untrusted`,
      );
    }
    if (!agent.roles.includes('planner')) {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        `planner agent '${agentId}' does not have the planner role`,
      );
    }

    const hasIntegrationBranch = await this.options.workspace.branchExists(task.integrationBranch);
    const startPoint = hasIntegrationBranch ? task.integrationBranch : task.baseCommit;

    const worktreeInput = {
      taskId,
      key: 'plan',
      branch: `${this.config().git?.branchPrefix ?? 'orchestra/'}${taskId}-plan`,
      startPoint,
    };
    let worktree: string | undefined;
    let planned: Planned | undefined;
    let lastErrors: string[] = [];
    let attempts = 0;
    const briefGate = new BriefGate(new Set(latestPlan.body.subtasks.map((s) => s.key)));

    try {
      worktree = await this.options.workspace.createWorktree(worktreeInput);
      let correction: string | undefined;
      for (
        let round = 0;
        round < MAX_PLAN_ATTEMPTS && !planned && taskService.getTask(taskId).task.state === 'running';
        round++
      ) {
        attempts++;
        const attempt = await this.attemptAmend(
          task,
          latestPlan,
          feedback,
          agentId,
          worktree,
          round,
          correction,
        );
        if (attempt.ok) {
          correction = briefGate.check(attempt, round);
          if (correction === undefined) planned = attempt;
          else this.logVagueBriefs(taskId, round, attempt);
        } else {
          lastErrors = attempt.errors;
          correction = attempt.answered ? buildCorrectionPrompt(attempt.errors, 'plan.v1') : undefined;
          this.options.logger?.warn('plan amend attempt failed', { taskId, round, errors: attempt.errors });
        }
      }
    } catch (e) {
      lastErrors = [`planner error: ${e instanceof Error ? e.message : String(e)}`];
    } finally {
      await this.cleanup(worktree, worktreeInput.branch);
    }
    planned ??= briefGate.fallback;

    if (taskService.getTask(taskId).task.state !== 'running') {
      return taskService.getTask(taskId).task;
    }
    if (!planned) {
      throw new OrchestraError(ErrorCodes.PlanInvalid, failureReason(attempts, lastErrors));
    }

    const saved = await taskService.savePlan(
      taskId,
      planned.plan,
      agentId,
      latestPlan.version,
      planned.warnings,
    );
    await taskService.approvePlan(taskId, saved.version);
    return taskService.getTask(taskId).task;
  }

  private async attemptAmend(
    task: TaskRecord,
    previousPlan: PlanRecord,
    userFeedback: string,
    agentId: string,
    worktree: string,
    round: number,
    correction: string | undefined,
  ): Promise<Attempt> {
    const { contextBuilder } = this.options;
    rmSync(path.join(worktree, RESULT_FILE), { force: true });
    writeFileSync(
      path.join(worktree, TASK_FILE),
      contextBuilder.buildTaskFile({
        task,
        plan: previousPlan,
        depSummaries: [],
        availableModels: this.modelCatalog().available,
        runKind: 'plan',
        round,
      }),
    );
    const prompt = [
      buildPrompt('plan'),
      `The user requested changes on the previous plan with the following feedback:\n${userFeedback}\n\nProduce an updated plan adhering to orchestra/plan.v1. Retain the existing subtasks (especially those already completed or in progress) and add new subtasks or dependencies necessary to address the feedback.`,
      ...(correction ? [correction] : []),
    ];
    const ran = await this.runPlanner(task, agentId, worktree, prompt.join('\n\n'));
    return ran.ok ? this.readPlan(worktree, ran.outcome) : ran;
  }

  private logVagueBriefs(taskId: string, round: number, planned: Planned): void {
    this.options.logger?.warn('plan brief vague', { taskId, round, briefs: planned.warnings.briefs });
  }

  /** One planner run followed by extraction and validation of what it produced. */
  private async attempt(
    task: TaskRecord,
    agentId: string,
    worktree: string,
    round: number,
    correction: string | undefined,
  ): Promise<Attempt> {
    const { contextBuilder } = this.options;
    // A result left behind by a failed run must not be mistaken for this run's answer.
    rmSync(path.join(worktree, RESULT_FILE), { force: true });
    writeFileSync(
      path.join(worktree, TASK_FILE),
      contextBuilder.buildTaskFile({
        task,
        depSummaries: [],
        availableModels: this.modelCatalog().available,
        runKind: 'plan',
        round,
      }),
    );
    const prompt = [buildPrompt('plan'), ...(correction ? [correction] : [])];
    const ran = await this.runPlanner(task, agentId, worktree, prompt.join('\n\n'));
    return ran.ok ? this.readPlan(worktree, ran.outcome) : ran;
  }

  /**
   * Starts the plan run and, when it fails on its model (or upstream), starts it again on another model
   * of the same agent (spec section 6.3). Fails the attempt for any other failure.
   */
  private async runPlanner(
    task: TaskRecord,
    agentId: string,
    worktree: string,
    prompt: string,
  ): Promise<{ ok: true; outcome: RunOutcome } | Extract<Attempt, { ok: false }>> {
    const { runManager, registry, selector } = this.options;
    const config = this.config();
    const switchKey = { taskId: task.id, subtaskId: null, kind: 'plan' } as const;
    const failedModels: string[] = [];
    let fallbackFrom: string | undefined;
    // Ends: every switch spends one of the key's few switches, and no switch is offered without one left.
    for (;;) {
      const agentCfg = registry.config(agentId);
      const sel =
        selector && agentCfg
          ? selector.select({
              kind: 'plan',
              agentId,
              agent: agentCfg,
              available: registry.models(agentId),
              pins: task.models,
              exclude: failedModels,
            })
          : undefined;
      const model = sel?.ok ? (sel.model ?? undefined) : undefined;
      const modelSource = sel?.ok ? sel.source : 'default';
      const handle = runManager.start({
        taskId: task.id,
        kind: 'plan',
        agentId,
        cwd: worktree,
        mode: 'read_only',
        prompt,
        model,
        modelSource,
        fallbackFrom,
        timeouts: runTimeouts(config),
      });
      const outcome = await handle.done;
      if (this.options.guard && !(await this.options.guard(task.id))) {
        return { ok: false, errors: ['stopped by the guard after the planner run'], answered: false };
      }
      if (outcome.state === 'succeeded') return { ok: true, outcome };
      const failure = classifyFailure(outcome);
      const runModel = this.options.taskService.getTask(task.id).runs.find((r) => r.id === handle.runId)?.model;
      const failedModel = model ?? runModel ?? agentCfg?.model ?? undefined;
      selector?.noteFailure(failure, agentId, failedModel);
      const nextExclude =
        failedModel && !failedModels.includes(failedModel) ? [...failedModels, failedModel] : failedModels;
      const hasTarget =
        selector !== undefined &&
        agentCfg !== undefined &&
        selector.selectSwitchTarget({
          kind: 'plan',
          agentId,
          agent: agentCfg,
          available: registry.models(agentId),
          pins: task.models,
          exclude: nextExclude,
        }).ok;
      const { step } = nextStep(failure, outcome, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource,
        switchAvailable: hasTarget && (selector?.canSwitch(switchKey) ?? false),
      });
      if (step.kind === 'switch_model' && selector) {
        selector.consumeSwitch(switchKey);
        if (failedModel && !failedModels.includes(failedModel)) {
          failedModels.push(failedModel);
        }
        fallbackFrom = handle.runId;
        continue;
      }
      const why = outcome.error?.message ?? outcome.stopReason ?? 'no reason given';
      return { ok: false, errors: [`the planner run ${outcome.state}: ${why}`], answered: false };
    }
  }

  private readPlan(worktree: string, outcome: RunOutcome): Attempt {
    const extracted = extractResult(worktree, outcome.finalText, 'plan.v1');
    if (!extracted.ok) return { ok: false, errors: extracted.errors, answered: true };
    const { errors, warnings, plan } = validatePlanSemantics(extracted.value, {
      knownModels: this.modelCatalog().known,
    });
    if (errors.length > 0) return { ok: false, errors, answered: true };
    return { ok: true, plan, warnings };
  }

  /**
   * The models a planner may name: those of agents that choose models by themselves (have `modelTiers`)
   * and implement or review. `available` leaves out models cooling down; `known` keeps them, since a
   * cooldown ends. `known` is undefined when no agent qualifies, so that nothing is removed from a plan.
   */
  private modelCatalog(): { available: AvailableModels[]; known: ReadonlySet<string> | undefined } {
    const { registry, selector } = this.options;
    const available: AvailableModels[] = [];
    const known = new Set<string>();
    for (const agentId of registry.ids()) {
      const agent = registry.config(agentId);
      if (!agent || !autoModelsEnabled(agent)) continue;
      if (!agent.roles.some((r) => r === 'implementer' || r === 'reviewer')) continue;
      // Same candidates as the ModelSelector: what the agent reports, else what the config names.
      const ids = registry.models(agentId) ?? [
        ...Object.keys(agent.modelTiers ?? {}),
        ...(agent.model ? [agent.model] : []),
      ];
      const models: AvailableModels['models'] = [];
      for (const id of new Set(ids)) {
        const tier = tierOf(agent, id);
        if (!tier) continue;
        known.add(id);
        if (selector?.cooldownUntil(agentId, id) !== undefined) continue;
        models.push({ id, tier, provider: providerOf(agentId, id, agent) });
      }
      available.push({ agentId, roles: agent.roles, models });
    }
    return { available, known: available.length > 0 ? known : undefined };
  }

  private config(): ConfigV1 {
    const { config } = this.options;
    return typeof config === 'function' ? config() : config;
  }

  private isPlanning(taskId: string): boolean {
    return this.options.taskService.getTask(taskId).task.state === 'planning';
  }

  private async cleanup(worktree: string | undefined, branch: string): Promise<void> {
    const { workspace, logger } = this.options;
    if (!worktree) return;
    try {
      await workspace.removeWorktree(worktree, { force: true });
      await workspace.deleteBranch(branch);
    } catch (e) {
      logger?.warn('could not remove the plan worktree and branch', { worktree, branch, error: String(e) });
    }
  }
}

function failureReason(attempts: number, errors: string[]): string {
  const shown = errors.slice(0, MAX_REASON_ERRORS).join('; ');
  const more = errors.length > MAX_REASON_ERRORS ? `; and ${errors.length - MAX_REASON_ERRORS} more` : '';
  return `planning failed after ${attempts} attempt${attempts === 1 ? '' : 's'}: ${shown}${more}`;
}
