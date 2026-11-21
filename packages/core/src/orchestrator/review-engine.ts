import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { ReviewV1, SubtaskRecord, SubtaskState } from '@orchestra/protocol';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { TASK_FILE, buildTaskFile } from './context-builder.ts';
import type { EngineModules, ReviewEngine } from './engine.ts';
import { classifyFailure, nextStep, NO_RETRIES, RATE_LIMIT_DELAYS_MS, unavailableDetail } from './failure-policy.ts';
import { buildPrompt } from './prompts.ts';
import { RESULT_FILE, buildCorrectionPrompt, extractResult, hasNoResult, missingResultPrompt } from './result-extractor.ts';
import { runTimeouts } from './run-manager.ts';
import type { RunOutcome } from './run-outcome.ts';
import type { ReviewerChoice } from './scheduler.ts';
import { MAIN_REPO_MODIFIED, TERMINAL_TASK_STATES } from './state-machine.ts';

export const DIFF_FILE = 'ORCHESTRA_DIFF.patch';

/** Blocked subtask reasons the user can recover from. */
export const NO_REVIEWER_REASON = 'no_reviewer';
export const REVIEW_REJECTED_REASON = 'review_rejected';
export const REVIEW_ROUNDS_EXHAUSTED_REASON = 'review_rounds_exhausted';

/** A review that fails (crash, timeout, invalid twice) is given to one more reviewer, then the subtask blocks. */
const MAX_REVIEWERS = 2;
/** The first review run, and the single correction of a review.v1 that failed validation (spec section 8). */
const MAX_RUNS_PER_REVIEWER = 2;

const DEFAULT_MAX_REVIEW_ROUNDS = DEFAULT_CONFIG.orchestration?.maxReviewRounds ?? 2;

/**
 * Spec section 8: the core does not trust `verdict` blindly. An `approve` that still lists a `blocker` or
 * `major` issue, or an acceptance criterion that is not met, counts as `request_changes`.
 */
export function effectiveVerdict(review: ReviewV1): ReviewV1['verdict'] {
  if (review.verdict !== 'approve') return review.verdict;
  const open =
    review.issues.some((i) => i.severity === 'blocker' || i.severity === 'major') ||
    review.acceptanceCheck.some((c) => !c.met);
  return open ? 'request_changes' : 'approve';
}

type Attempt =
  | { kind: 'reviewed'; review: ReviewV1; runId: string; reviewer: string }
  /** This reviewer could not deliver a review; the next one may. */
  | { kind: 'failed'; reason: string; failedModel?: string | null }
  /** The model failed (spec section 6.3): the same agent is asked again on another model. */
  | { kind: 'switch_model'; runId: string; next: ReviewerChoice; failedModel: string | null }
  /** The task stopped running or was failed by the main-repo guard: nothing more is started. */
  | { kind: 'stopped' };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isInvalidState = (error: unknown) =>
  error instanceof OrchestraError && error.code === ErrorCodes.InvalidState;

/**
 * Spec section 8, step "Review chéo": a reviewer other than the implementer reads the subtask's diff in the
 * implementer's worktree (read-only) and answers with a `review.v1`; this class applies the verdict to the
 * subtask (`approved`, `changes_requested`, `blocked`). Starting the fix run and the merge that follow is the
 * Engine's job, so that one place sequences the steps and a failure here never touches a flow that is running.
 */
class DefaultReviewEngine implements ReviewEngine {
  private readonly modules: EngineModules;

  constructor(modules: EngineModules) {
    this.modules = modules;
  }

  async review(subtaskId: string): Promise<void> {
    const { store, scheduler, logger } = this.modules;
    const subtask = store.subtasks.get(subtaskId);
    if (subtask?.state !== 'in_review') return;
    const { taskId } = subtask;

    const runs = store.runs
      .listByTask(taskId)
      .filter(
        (r) =>
          r.subtaskId === subtaskId &&
          (r.kind === 'implement' || r.kind === 'fix') &&
          r.state === 'succeeded',
      );
    const lastRun = runs.at(-1);
    const implementer = {
      agentId: lastRun?.agentId ?? subtask.assignedAgent ?? '',
      model: lastRun?.model ?? null,
    };

    const tried: { agentId: string; model: string | null }[] = [];
    for (let reviewers = 0; reviewers < MAX_REVIEWERS; reviewers++) {
      if (!this.running(taskId)) return;
      let reviewer = scheduler.pickReviewer(subtask, implementer, { exclude: tried });
      if (reviewer === undefined) break;
      let fallbackFrom: string | undefined;
      let attempt: Attempt;
      for (;;) {
        attempt = await this.attempt(subtaskId, reviewer, implementer, tried, fallbackFrom);
        const recordedModel =
          attempt.kind === 'switch_model' || attempt.kind === 'failed'
            ? (attempt.failedModel ?? reviewer.model)
            : reviewer.model;
        if (!tried.some((t) => t.agentId === reviewer!.agentId && t.model === recordedModel)) {
          tried.push({ agentId: reviewer.agentId, model: recordedModel });
        }
        if (attempt.kind !== 'switch_model') break;
        reviewer = attempt.next;
        fallbackFrom = attempt.runId;
      }
      if (attempt.kind === 'stopped') return;
      if (attempt.kind === 'reviewed') {
        await this.apply(subtaskId, attempt.review, attempt.runId, attempt.reviewer);
        return;
      }
      logger.warn('review: reviewer failed', {
        subtaskId,
        reviewer: reviewer.agentId,
        reason: attempt.kind === 'failed' ? attempt.reason : 'model_failed',
      });
    }
    // A paused task keeps the subtask in review: the review starts again when the task resumes.
    if (this.running(taskId)) {
      await this.settle(subtaskId, 'blocked', NO_REVIEWER_REASON, { tried });
    }
  }

  /** One reviewer's attempt, holding its slot for the runs of the attempt; the slot is released exactly once. */
  private async attempt(
    subtaskId: string,
    reviewer: ReviewerChoice,
    implementer: { agentId: string; model: string | null },
    tried: { agentId: string; model: string | null }[],
    fallbackFrom: string | undefined,
  ): Promise<Attempt> {
    const { registry } = this.modules;
    const taskId = this.subtask(subtaskId).taskId;
    const inReview = () => this.modules.store.subtasks.get(subtaskId)?.state === 'in_review';
    if (!(await this.modules.acquireSlot(reviewer.agentId, taskId, inReview))) {
      return this.running(taskId) ? { kind: 'failed', reason: 'no_slot' } : { kind: 'stopped' };
    }
    try {
      return await this.runReview(subtaskId, reviewer, implementer, tried, fallbackFrom);
    } finally {
      registry.release(reviewer.agentId);
    }
  }

  private async runReview(
    subtaskId: string,
    reviewer: ReviewerChoice,
    implementer: { agentId: string; model: string | null },
    tried: { agentId: string; model: string | null }[],
    fallbackFrom: string | undefined,
  ): Promise<Attempt> {
    const { workspace, runManager, taskService, config } = this.modules;
    const initial = this.subtask(subtaskId);
    const { taskId } = initial;
    const { worktreePath: worktree, branch } = initial;
    if (!worktree || !branch) throw new Error(`subtask ${subtaskId} has no worktree to review`);

    // What the reviewer must leave as it found it; a run that fails has no say in it.
    const head = await workspace.worktreeHead(worktree);
    const base = initial.baseCommit ?? (await this.legacyBase(taskId, worktree));
    writeFileSync(path.join(worktree, DIFF_FILE), await workspace.diff(base, head, { cwd: worktree }));

    let correction: string[] | undefined;
    for (let run = 0; run < MAX_RUNS_PER_REVIEWER; run++) {
      if (!this.running(taskId)) return { kind: 'stopped' };
      this.writeTaskFile(subtaskId);
      const prompt = [
        buildPrompt('review'),
        ...(correction ? [buildCorrectionPrompt(correction, 'review.v1')] : []),
      ].join('\n\n');
      const handle = runManager.start({
        taskId,
        subtaskId,
        kind: 'review',
        agentId: reviewer.agentId,
        model: reviewer.model ?? undefined,
        modelSource: reviewer.source,
        // Only the run right after a model switch is a fallback; a correction run is not.
        fallbackFrom: run === 0 ? fallbackFrom : undefined,
        cwd: worktree,
        mode: 'read_only',
        prompt,
        timeouts: runTimeouts(config()),
        // A turn with no review at all (agy stops when a command is refused) is asked once more in the same
        // session; an invalid review is still corrected by the next run, with its errors.
        followUp: (finalText) => (hasNoResult(worktree, finalText) ? missingResultPrompt('review.v1') : undefined),
      });
      const outcome = await handle.done;

      // Fail closed: a worktree that still holds what the reviewer left must never reach a fix or a merge.
      try {
        await this.keepReadOnly(subtaskId, handle.runId, reviewer.agentId, worktree, { branch, head });
      } catch (error) {
        this.modules.logger.error('review: could not restore the worktree', {
          subtaskId,
          runId: handle.runId,
          reviewer: reviewer.agentId,
          error: messageOf(error),
        });
        return { kind: 'failed', reason: `worktree_not_restored: ${messageOf(error)}` };
      }
      if (TERMINAL_TASK_STATES.includes(taskService.getTask(taskId).task.state)) return { kind: 'stopped' };
      if (!(await this.modules.guardMainRepo(taskId))) {
        await this.settle(subtaskId, 'failed', MAIN_REPO_MODIFIED);
        return { kind: 'stopped' };
      }
      // A budget pause cut the review short: not the reviewer's failure. The subtask stays in review and is
      // reviewed again after the resume (`Engine.endFlow` when the resume came before this point).
      if (outcome.state === 'cancelled' && this.modules.cancelledByPause(handle.runId)) return { kind: 'stopped' };
      if (outcome.state !== 'succeeded') {
        return this.failed(reviewer, handle.runId, outcome, subtaskId, implementer, tried);
      }

      const extracted = extractResult(worktree, outcome.finalText, 'review.v1');
      if (extracted.ok) {
        return { kind: 'reviewed', review: extracted.value, runId: handle.runId, reviewer: reviewer.agentId };
      }
      correction = extracted.errors;
      this.modules.logger.warn('review: invalid review.v1', {
        subtaskId,
        reviewer: reviewer.agentId,
        runId: handle.runId,
        errors: extracted.errors.slice(0, 5),
      });
    }
    return { kind: 'failed', reason: `invalid_review: ${(correction ?? []).slice(0, 5).join('; ')}` };
  }

  private failed(
    reviewer: ReviewerChoice,
    runId: string,
    outcome: RunOutcome,
    subtaskId: string,
    implementer: { agentId: string; model: string | null },
    tried: { agentId: string; model: string | null }[],
  ): Attempt {
    const { selector, scheduler, store, registry, logger } = this.modules;
    const subtask = this.subtask(subtaskId);
    const failure = classifyFailure(outcome);
    const detail =
      failure === 'unavailable' ? unavailableDetail(outcome) : (outcome.error?.message ?? outcome.stopReason ?? outcome.state);
    const failedModel =
      reviewer.model ??
      store.runs.get(runId)?.model ??
      registry.config(reviewer.agentId)?.model ??
      null;
    selector?.noteFailure(failure, reviewer.agentId, failedModel);
    if (selector) {
      const nextExclude = !tried.some((t) => t.agentId === reviewer.agentId && t.model === failedModel)
        ? [...tried, { agentId: reviewer.agentId, model: failedModel }]
        : tried;
      const next = scheduler.pickReviewer(subtask, implementer, {
        exclude: nextExclude,
        agentId: reviewer.agentId,
      });
      const switchKey = { taskId: subtask.taskId, subtaskId, kind: 'review' } as const;
      const { step } = nextStep(failure, outcome, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource: reviewer.source,
        switchAvailable: next !== undefined && selector.canSwitch(switchKey),
      });
      if (step.kind === 'switch_model' && next !== undefined) {
        selector.consumeSwitch(switchKey);
        logger.warn('review: switching model', { runId, reviewer: reviewer.agentId, model: failedModel });
        return { kind: 'switch_model', runId, next, failedModel };
      }
    }
    // An agent that cannot start is not asked again until its health is probed anew (spec section 13).
    if (failure === 'unavailable') this.modules.registry.markUnavailable(reviewer.agentId, detail);
    logger.warn('review run did not succeed', { runId, reviewer: reviewer.agentId, failure, detail });
    return { kind: 'failed', reason: `${failure}: ${detail}`, failedModel };
  }

  /** The reviewer's run is read-only: anything it changed or committed in the worktree is undone. */
  private async keepReadOnly(
    subtaskId: string,
    runId: string,
    reviewer: string,
    worktree: string,
    expected: { branch: string; head: string },
  ): Promise<void> {
    const found = await this.modules.workspace.discardChanges(worktree, expected);
    if (found) {
      this.modules.logger.warn('review: the reviewer changed the worktree; its changes were discarded', {
        subtaskId,
        runId,
        reviewer,
        status: found.status,
        movedHeadTo: found.head === expected.head ? undefined : found.head,
        switchedToBranch: found.branch === expected.branch ? undefined : found.branch,
      });
    }
  }

  /** For a subtask whose base commit was never stored: where its branch forked from the integration branch. */
  private async legacyBase(taskId: string, worktree: string): Promise<string> {
    const { integrationBranch } = this.modules.taskService.getTask(taskId).task;
    return this.modules.workspace.mergeBase(integrationBranch, 'HEAD', { cwd: worktree });
  }

  private writeTaskFile(subtaskId: string): void {
    const subtask = this.subtask(subtaskId);
    const detail = this.modules.taskService.getTask(subtask.taskId);
    const worktree = subtask.worktreePath as string;
    // A result left behind by an earlier run must not be mistaken for this run's answer.
    rmSync(path.join(worktree, RESULT_FILE), { force: true });
    writeFileSync(
      path.join(worktree, TASK_FILE),
      buildTaskFile({
        task: detail.task,
        plan: detail.plans.find((p) => p.id === subtask.planId),
        subtask,
        depSummaries: [],
        implementerReport: subtask.report,
        runKind: 'review',
        round: subtask.reviewRound,
      }),
    );
  }

  /** Stores the review and moves the subtask on according to the verdict the core applies, atomically. */
  private async apply(subtaskId: string, review: ReviewV1, runId: string, reviewer: string): Promise<void> {
    const { taskService, config, logger } = this.modules;
    const verdict = effectiveVerdict(review);
    const maxRounds = config().orchestration?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    try {
      await taskService.applyReview({
        subtaskId,
        runId,
        verdict,
        body: review,
        reviewerAgent: reviewer,
        decide: (round) => {
          if (verdict === 'approve') return { to: 'approved', reason: 'review approved' };
          if (verdict === 'request_changes' && round < maxRounds) {
            return { to: 'changes_requested', reason: `changes requested (round ${round + 1})` };
          }
          const reason = verdict === 'reject' ? REVIEW_REJECTED_REASON : REVIEW_ROUNDS_EXHAUSTED_REASON;
          return { to: 'blocked', reason };
        },
      });
    } catch (error) {
      // The task ended or the user moved the subtask while the reviewer worked: the review no longer counts.
      if (!isInvalidState(error)) throw error;
      logger.warn('review: subtask moved meanwhile, review dropped', { subtaskId, error: messageOf(error) });
    }
  }

  /** Moves an `in_review` subtask on; one that someone else already moved is left alone. */
  private async settle(
    subtaskId: string,
    to: SubtaskState,
    reason: string,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    if (this.modules.store.subtasks.get(subtaskId)?.state !== 'in_review') return;
    try {
      await this.modules.taskService.transitionSubtask(subtaskId, to, reason, payload);
    } catch (error) {
      if (!isInvalidState(error)) throw error;
      this.modules.logger.warn('review: subtask moved meanwhile', { subtaskId, to, error: messageOf(error) });
    }
  }

  private running(taskId: string): boolean {
    return this.modules.taskService.getTask(taskId).task.state === 'running';
  }

  private subtask(subtaskId: string): SubtaskRecord {
    const found = this.modules.store.subtasks.get(subtaskId);
    if (!found) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    return found;
  }
}

export function createReviewEngine(modules: EngineModules): ReviewEngine {
  return new DefaultReviewEngine(modules);
}
