import { ErrorCodes, OrchestraError, validatePlan } from '@orchestra/protocol';
import type {
  ClientRef,
  CoreEvent,
  ModelPins,
  PlanRecord,
  PlanV1,
  ReviewRecord,
  ReviewV1,
  RunKind,
  RunRecord,
  SubtaskRecord,
  SubtaskState,
  TaskBudget,
  TaskDetail,
  TaskIntegration,
  TaskMode,
  TaskRecord,
  TaskState,
} from '@orchestra/protocol';
import { createEventPublisher } from '../store/event-publisher.ts';
import type { EventPublisher, NewEvent } from '../store/event-publisher.ts';
import type { RunRow, Store, TaskRow } from '../store/index.ts';
import type { WorkspaceManager } from '../workspace/workspace-manager.ts';
import type { Clock } from '../util/clock.ts';
import type { EventBus } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import { createKeyedMutex } from '../util/mutex.ts';
import { checkClearModels, resolvePins } from './model-pins.ts';
import type { PinContext, RawPins } from './model-pins.ts';
import { validatePlanSemantics } from './plan-validate.ts';
import {
  MAIN_REPO_MODIFIED,
  TASK_ENDED_REASON,
  TASK_TRANSITIONS,
  TERMINAL_TASK_STATES,
  canTransitionSubtask,
  canTransitionTask,
  interruptedReason,
} from './state-machine.ts';
import { computeProgress } from './task-progress.ts';

export type TaskServiceOptions = {
  store: Store;
  bus: EventBus;
  clock: Clock;
  workspace: Pick<WorkspaceManager, 'headCommit' | 'createBranch' | 'deleteBranch'>;
  /** Matches config `git.branchPrefix`. */
  branchPrefix?: string;
  /** Agents and rules that model pins are checked against; without it a task cannot be created with pins. */
  modelPins?: () => PinContext | Promise<PinContext>;
};

export type CreateTaskInput = {
  title: string;
  description: string;
  mode: TaskMode;
  scope?: string[];
  budget?: TaskBudget;
  /** Plans the task instead of the configured planner role. */
  plannerAgent?: string;
  /** Per-kind model pins as the user wrote them; validated and stored resolved. */
  models?: RawPins;
  clientRequestId?: string;
  client?: ClientRef;
};

export type ListTasksInput = { state?: TaskState; limit?: number; cursor?: string };

export type SubtaskFields = Partial<
  Pick<
    SubtaskRecord,
    'assignedAgent' | 'worktreePath' | 'headCommit' | 'baseCommit' | 'reviewRound' | 'report'
  >
>;

const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

type Append = (event: NewEvent) => CoreEvent;

export type ContinueTaskOptions = {
  /** Merged into the task's budget (e.g. a raised `maxUsd`). */
  budget?: TaskBudget;
  /** Replaces the task's planner agent. */
  plannerAgent?: string;
  /** Resolved pins, merged per run kind into the task's pins. */
  models?: ModelPins;
  /** Run kinds whose stored pins are removed before `models` is merged (spec §8). */
  clearModels?: RunKind[];
  /** The connection that asked to continue; named in the event. */
  client?: ClientRef;
};

/** Reasons `engine.ts` gives a subtask it cancels because its task ended (`settle('cancelled', …)`). */
const INTERRUPTED_BY_TASK_END = [interruptedReason('failed'), TASK_ENDED_REASON];
const REVIVE_REASON = 'revived on continue';

const notFound = (what: string, id: string) =>
  new OrchestraError(ErrorCodes.NotFound, `${what} ${id} not found`);

/** Task ids per `IN (…)` of the legacy-failure events query (SQLite caps bound variables). */
const LEGACY_FAILURE_CHUNK = 500;

/** A state that `failed` can go back to; anything else counts as unknown. */
const validFailedFrom = (s: unknown): TaskState | undefined =>
  TASK_TRANSITIONS.failed.includes(s as TaskState) ? (s as TaskState) : undefined;

/** True when the row stores both a usable `failedFrom` and a `failedReason`: no events needed. */
const failureIsStored = (task: TaskRow): boolean =>
  validFailedFrom(task.failedFrom) !== undefined && task.failedReason !== undefined;

/**
 * `failedFrom`/`failedReason` of a failed task: the stored values, else derived for legacy rows from the
 * last `task.state_changed` with `to: 'failed'` (its `from`; if that is `paused`, the `from` of the latest
 * earlier event with `to: 'paused'`). `changes` are the task's `task.state_changed` payloads, oldest first.
 * A state that `failed` cannot go back to counts as unknown.
 */
function deriveFailure(
  task: TaskRow,
  changes: Record<string, unknown>[],
): { from?: TaskState; reason?: string } {
  if (task.state !== 'failed') return {};
  let from = validFailedFrom(task.failedFrom);
  let reason = task.failedReason;
  if (from === undefined || reason === undefined) {
    const at = changes.findLastIndex((p) => p.to === 'failed');
    const failure = changes[at];
    if (failure) {
      const derived =
        failure.from === 'paused' ? changes.slice(0, at).findLast((p) => p.to === 'paused')?.from : failure.from;
      from ??= validFailedFrom(derived);
      if (typeof failure.reason === 'string') reason ??= failure.reason;
    }
  }
  return { ...(from !== undefined ? { from } : {}), ...(reason !== undefined ? { reason } : {}) };
}

// Core-only columns stay out of the records that cross the RPC boundary.
function toTaskRecord(row: TaskRow): TaskRecord {
  const record: TaskRow = { ...row };
  delete record.clientRequestId;
  delete record.pausedFrom;
  return record;
}

function toRunRecord(row: RunRow): RunRecord {
  const record: RunRow = { ...row };
  delete record.pid;
  return record;
}

/**
 * Owns the task and subtask state machines (spec §7). Every state change writes the row and appends its
 * event in one transaction and reaches the bus only after the commit; all changes of one task and its
 * subtasks go through one per-task mutex.
 */
export class TaskService {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly workspace: TaskServiceOptions['workspace'];
  private readonly branchPrefix: string;
  private readonly modelPins?: () => PinContext | Promise<PinContext>;
  private readonly publisher: EventPublisher;
  private readonly mutex = createKeyedMutex();

  constructor(options: TaskServiceOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.workspace = options.workspace;
    this.branchPrefix = options.branchPrefix ?? 'orchestra/';
    this.modelPins = options.modelPins;
    this.publisher = createEventPublisher(options.store, options.bus);
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    const create = async (): Promise<TaskRecord> => {
      if (input.clientRequestId !== undefined) {
        const existing = this.store.tasks.getByClientRequestId(input.clientRequestId);
        if (existing) return this.record(existing);
      }
      // Before any git work, so a rejected pin leaves neither a task nor a branch.
      const models = await this.resolveTaskPins(input.models, input.plannerAgent);
      await this.assertPlannerAgent(input.plannerAgent);
      const id = newId();
      const baseCommit = await this.workspace.headCommit();
      const integrationBranch = `${this.branchPrefix}${id}`;
      await this.workspace.createBranch(integrationBranch, baseCommit);
      const now = this.clock.now();
      const row: TaskRow = {
        id,
        title: input.title,
        description: input.description,
        state: 'draft',
        mode: input.mode,
        baseCommit,
        integrationBranch,
        createdAt: now,
        updatedAt: now,
      };
      if (input.plannerAgent) row.plannerAgent = input.plannerAgent;
      if (input.scope) row.scope = input.scope;
      if (input.budget) row.budget = input.budget;
      if (models) row.models = models;
      if (input.clientRequestId !== undefined) row.clientRequestId = input.clientRequestId;
      if (input.client?.clientKind) row.createdByKind = input.client.clientKind;
      if (input.client?.clientName) row.createdByName = input.client.clientName;
      try {
        this.publisher.transact((append) => {
          this.store.tasks.insert(row);
          append({
            taskId: id,
            type: 'task.created',
            ts: now,
            payload: {
              title: row.title,
              mode: row.mode,
              baseCommit,
              integrationBranch,
              ...(input.plannerAgent ? { plannerAgent: input.plannerAgent } : {}),
              ...(input.client?.clientKind ? { clientKind: input.client.clientKind } : {}),
              ...(input.client?.clientName ? { clientName: input.client.clientName } : {}),
            },
          });
        });
      } catch (err) {
        await this.workspace.deleteBranch(integrationBranch).catch(() => {});
        throw err;
      }
      return this.record(row);
    };
    // Serialising per request id makes concurrent retries of one request converge on a single task.
    return input.clientRequestId === undefined
      ? create()
      : this.mutex.run(`create:${input.clientRequestId}`, create);
  }

  /**
   * Validates the pins a user wrote (`task.create`, `task.continue`) and resolves them for storage; a plan
   * pin without an agent takes `plannerAgent`. InvalidParams when a pin is wrong or the plan pin names an
   * agent other than `plannerAgent`.
   */
  async resolveTaskPins(raw: RawPins | undefined, plannerAgent?: string): Promise<ModelPins | undefined> {
    const models = await this.resolveModels(raw, plannerAgent);
    const pinAgent = models?.plan?.agent;
    if (plannerAgent && pinAgent && pinAgent !== plannerAgent) {
      throw new OrchestraError(
        ErrorCodes.InvalidParams,
        `plan pin agent "${pinAgent}" differs from plannerAgent "${plannerAgent}"`,
        { pinAgent, plannerAgent },
      );
    }
    return models;
  }

  /**
   * A task's `plannerAgent` must be a configured agent with the `planner` role (P5 spec §3: a headless
   * agent never plans). InvalidParams otherwise, like `assertImplementer` in the engine. Does nothing
   * without a `plannerAgent` or without the agent registry (nothing to check against).
   */
  async assertPlannerAgent(agentId: string | undefined): Promise<void> {
    if (agentId === undefined || !this.modelPins) return;
    const ctx = await this.modelPins();
    if (ctx.agents(agentId)?.roles.includes('planner')) return;
    throw new OrchestraError(
      ErrorCodes.InvalidParams,
      `agent ${agentId} cannot plan tasks: it is unknown or lacks the planner role`,
      { agentId, role: 'planner' },
    );
  }

  private async resolveModels(
    raw: RawPins | undefined,
    plannerAgent?: string,
  ): Promise<ModelPins | undefined> {
    if (!raw || Object.keys(raw).length === 0) return undefined;
    if (!this.modelPins) {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        'model pins need the agent registry, which is not configured',
      );
    }
    const ctx = await this.modelPins();
    return resolvePins(raw, ctx, { plannerAgent });
  }

  transitionTask(
    taskId: string,
    to: TaskState,
    reason?: string,
    payload?: Record<string, unknown>,
    options: {
      /** Checked inside the lock: the change is refused (InvalidState) unless the task is in this state. */
      from?: TaskState;
      /** Written with the state (null clears it). */
      integration?: TaskIntegration | null;
      /** Optional budget update (e.g. when resuming a paused task). */
      budget?: TaskBudget;
    } = {},
  ): Promise<TaskRecord> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const task = this.store.tasks.get(taskId);
        if (!task) throw notFound('task', taskId);
        if (options.from !== undefined && task.state !== options.from) {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `task ${taskId} is ${task.state}, not ${options.from}`,
          );
        }
        if (options.integration !== undefined) {
          this.store.tasks.update(taskId, { integration: options.integration });
        }
        if (options.budget !== undefined) {
          const mergedBudget = { ...(task.budget ?? {}), ...options.budget };
          this.store.tasks.update(taskId, { budget: mergedBudget });
        }
        return this.record(this.applyTaskTransition(append, task, to, reason, payload));
      }),
    );
  }

  /**
   * Resumes a paused task into the state it was paused from (`task.pausedFrom`), optionally raising
   * the budget.
   */
  resumeTask(
    taskId: string,
    options: { budget?: TaskBudget; reason?: string } = {},
  ): Promise<TaskRecord> {
    return this.mutex.run(taskId, () => {
      const task = this.store.tasks.get(taskId);
      if (!task) throw notFound('task', taskId);
      if (task.state !== 'paused') {
        throw new OrchestraError(ErrorCodes.InvalidState, `task ${taskId} is ${task.state}, not paused`);
      }
      const to = task.pausedFrom;
      if (!to) {
        throw new OrchestraError(
          ErrorCodes.InvalidState,
          `task ${taskId} has no recorded state it paused from`,
        );
      }
      return this.publisher.transact((append) => {
        const mergedBudget = options.budget !== undefined ? { ...(task.budget ?? {}), ...options.budget } : undefined;
        if (mergedBudget !== undefined) {
          this.store.tasks.update(taskId, { budget: mergedBudget });
        }
        return this.record(
          this.applyTaskTransition(append, task, to, options.reason ?? 'resumed', {
            ...(mergedBudget ? { budget: mergedBudget } : {}),
          }),
        );
      });
    });
  }

  /**
   * Takes a `failed` task back to the state it failed from (P4 spec §5.3), in one transaction:
   * - InvalidState unless the task is `failed` and its `failedFrom` is known (`failedFromOf`).
   * - Removes the pins of `clearModels` first (InvalidParams for an unknown kind or one also in `models`),
   *   then merges `budget` and `models` into the task's own and replaces `plannerAgent`; a new `plannerAgent`
   *   without a new `plan` pin drops a stored `plan` pin of another agent.
   * - Unless the target is `draft`/`planning`, first revives the subtasks the failure interrupted
   *   (`reviveInterrupted`), then moves the task (`reason: 'user continue'`, payload `failedReason` and
   *   the client; `clearedModels` when a pin was removed by `clearModels`). Branches, budget limits and the
   *   main-repo confirmation are for the engine to check.
   */
  continueTask(taskId: string, options: ContinueTaskOptions = {}): Promise<TaskRecord> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const task = this.store.tasks.get(taskId);
        if (!task) throw notFound('task', taskId);
        if (task.state !== 'failed') {
          throw new OrchestraError(ErrorCodes.InvalidState, `task ${taskId} is ${task.state}, not failed`);
        }
        const failure = this.failureOf(task);
        const to = failure.from;
        if (!to) {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `task ${taskId} has no recorded state it failed from`,
          );
        }
        const patch: Partial<TaskRow> = {};
        if (options.budget !== undefined) patch.budget = { ...(task.budget ?? {}), ...options.budget };
        if (options.plannerAgent !== undefined) patch.plannerAgent = options.plannerAgent;
        // A new planner without a new plan pin: the stored plan pin named the old agent's model, and it would
        // still decide the planner (it wins over `plannerAgent`), so it goes.
        const dropPlanPin =
          options.plannerAgent !== undefined &&
          options.models?.plan === undefined &&
          task.models?.plan !== undefined &&
          task.models.plan.agent !== options.plannerAgent;
        const clear =
          options.clearModels !== undefined ? checkClearModels(options.clearModels, options.models) : [];
        const clearedModels = clear.filter((kind) => task.models?.[kind] !== undefined);
        if (options.models !== undefined || dropPlanPin || clearedModels.length > 0) {
          const models: ModelPins = { ...(task.models ?? {}) };
          for (const kind of clearedModels) delete models[kind];
          Object.assign(models, options.models ?? {});
          if (dropPlanPin) delete models.plan;
          patch.models = models;
        }
        if (Object.keys(patch).length > 0) this.store.tasks.update(taskId, patch);
        if (to !== 'draft' && to !== 'planning') this.reviveInterrupted(append, taskId);
        const { client } = options;
        return this.record(
          this.applyTaskTransition(
            append,
            task,
            to,
            'user continue',
            {
              ...(failure.reason !== undefined ? { failedReason: failure.reason } : {}),
              ...(clearedModels.length > 0 ? { clearedModels } : {}),
              ...(client?.clientKind ? { clientKind: client.clientKind } : {}),
              ...(client?.clientName ? { clientName: client.clientName } : {}),
            },
            { continueTo: to },
          ),
        );
      }),
    );
  }

  /**
   * The state a `failed` task would continue into: the stored `failed_from`, else (tasks that failed
   * before it was recorded) derived from the events. Undefined when the task is not failed or it is not known.
   */
  failedFromOf(taskId: string): TaskState | undefined {
    const task = this.store.tasks.get(taskId);
    if (!task) throw notFound('task', taskId);
    return this.failureOf(task).from;
  }

  /**
   * Revival on continue, for new and legacy failed tasks alike: the failure path itself is unchanged
   * (spec §5.3, update of 2026-11-20). A subtask goes to `ready` (reason `revived on continue`) when it is:
   * - `cancelled` and its last `subtask.state_changed` reason is `task failed` or `task ended`;
   * - `failed` with reason `main_repo_modified`;
   * - `in_progress`/`in_review` (no live run of a failed task exists).
   * `merged`, `approved`, `skipped`, and `failed`/`blocked` for any other reason are left alone.
   */
  private reviveInterrupted(append: Append, taskId: string): void {
    for (const subtask of this.interruptedSubtasks(taskId)) {
      this.applySubtaskTransition(append, subtask, 'ready', REVIVE_REASON, undefined, { revive: true });
    }
  }

  /** The subtasks a continue of the task would revive (`reviveInterrupted`), as they are now. */
  interruptedSubtasks(taskId: string): SubtaskRecord[] {
    const lastReason = new Map<string, unknown>();
    for (const p of this.payloadsOf(taskId, 'subtask.state_changed')) {
      lastReason.set(String(p.subtaskId), p.reason);
    }
    return this.store.subtasks.listByTask(taskId).filter((subtask) => {
      const reason = lastReason.get(subtask.id);
      return (
        (subtask.state === 'cancelled' && INTERRUPTED_BY_TASK_END.includes(reason as string)) ||
        (subtask.state === 'failed' && reason === MAIN_REPO_MODIFIED) ||
        subtask.state === 'in_progress' ||
        subtask.state === 'in_review'
      );
    });
  }

  /** Payload of the task's last `task.state_changed` to `failed` (e.g. its `changedFiles`); undefined if none. */
  failurePayloadOf(taskId: string): Record<string, unknown> | undefined {
    return this.payloadsOf(taskId, 'task.state_changed').findLast((p) => p.to === 'failed');
  }

  /**
   * `failedFrom`/`failedReason` of a failed task (see `deriveFailure`). `changes` are the task's
   * `task.state_changed` payloads when the caller already has them (`listTasks` reads them for a whole page);
   * otherwise they are read, and only when something has to be derived.
   */
  private failureOf(task: TaskRow, changes?: Record<string, unknown>[]): { from?: TaskState; reason?: string } {
    if (task.state !== 'failed') return {};
    const read = changes ?? (failureIsStored(task) ? [] : this.payloadsOf(task.id, 'task.state_changed'));
    return deriveFailure(task, read);
  }

  /**
   * `task.state_changed` payloads (oldest first) of the failed rows that still need `failedFrom` or
   * `failedReason` derived: one query per 500 ids instead of one per task.
   */
  private legacyFailureChanges(rows: TaskRow[]): Map<string, Record<string, unknown>[]> {
    const byTask = new Map<string, Record<string, unknown>[]>();
    const ids = rows.filter((r) => r.state === 'failed' && !failureIsStored(r)).map((r) => r.id);
    for (let i = 0; i < ids.length; i += LEGACY_FAILURE_CHUNK) {
      const chunk = ids.slice(i, i + LEGACY_FAILURE_CHUNK);
      const found = this.store.db.sqlite
        .prepare(
          `SELECT task_id, payload_json FROM events WHERE type = 'task.state_changed' AND task_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY seq`,
        )
        .all(...chunk) as { task_id: string; payload_json: string }[];
      for (const r of found) {
        const list = byTask.get(r.task_id) ?? [];
        list.push((JSON.parse(r.payload_json) ?? {}) as Record<string, unknown>);
        byTask.set(r.task_id, list);
      }
    }
    return byTask;
  }

  /** Payloads of one event type of a task, oldest first; reads no other events (agent output stays unparsed). */
  private payloadsOf(taskId: string, type: CoreEvent['type']): Record<string, unknown>[] {
    const rows = this.store.db.sqlite
      .prepare('SELECT payload_json FROM events WHERE task_id = ? AND type = ? ORDER BY seq')
      .all(taskId, type) as { payload_json: string }[];
    return rows.map((r) => (JSON.parse(r.payload_json) ?? {}) as Record<string, unknown>);
  }

  /**
   * The RPC record of a row; a failed task carries `failedFrom`/`failedReason` whenever they are known.
   * Only the RPC reads (`getTask(id, { progress: true })`, `listTasks`) ask for `withProgress`: the summary is
   * computed, never stored, and neither mutations nor the engine's internal `getTask` calls pay for it.
   */
  private record(
    row: TaskRow,
    withProgress?: { subtasks: SubtaskRecord[]; runs: RunRecord[] },
    changes?: Record<string, unknown>[],
  ): TaskRecord {
    const record = toTaskRecord(row);
    if (row.state === 'failed') {
      const failure = this.failureOf(row, changes);
      delete record.failedFrom;
      delete record.failedReason;
      if (failure.from !== undefined) record.failedFrom = failure.from;
      if (failure.reason !== undefined) record.failedReason = failure.reason;
    }
    if (withProgress) {
      // `pausedFrom` is a row-only field, so progress is computed from the row (with the resolved failedFrom).
      const resolved: TaskRow = { ...row };
      delete resolved.failedFrom;
      if (record.failedFrom !== undefined) resolved.failedFrom = record.failedFrom;
      record.progress = computeProgress(this.store, resolved, withProgress.subtasks, withProgress.runs);
    }
    return record;
  }

  /**
   * Spec section 7: `running → integrating`, only while every subtask is `merged` or `skipped` (checked
   * inside the lock, InvalidState otherwise). Clears what the previous integration left in `integration`.
   */
  startIntegration(taskId: string): Promise<TaskRecord> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const task = this.store.tasks.get(taskId);
        if (!task) throw notFound('task', taskId);
        const subtasks = this.store.subtasks.listByTask(taskId);
        const open = subtasks.filter((s) => s.state !== 'merged' && s.state !== 'skipped');
        if (task.state !== 'running' || subtasks.length === 0 || open.length > 0) {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `task ${taskId} cannot integrate: it is ${task.state}` +
              (open.length > 0 ? `, ${open.map((s) => `${s.key} is ${s.state}`).join(', ')}` : ''),
          );
        }
        this.store.tasks.update(taskId, { integration: null });
        return this.record(
          this.applyTaskTransition(append, task, 'integrating', 'every subtask merged or skipped'),
        );
      }),
    );
  }

  transitionSubtask(
    subtaskId: string,
    to: SubtaskState,
    reason?: string,
    payload?: Record<string, unknown>,
    /** Checked inside the lock: the change is refused (InvalidState) unless the owning task is in this state. */
    requireTaskState?: TaskState,
  ): Promise<SubtaskRecord> {
    // The owning task never changes, so reading it before taking the lock is safe.
    const owner = this.store.subtasks.get(subtaskId);
    if (!owner) return Promise.reject(notFound('subtask', subtaskId));
    return this.mutex.run(owner.taskId, () =>
      this.publisher.transact((append) => {
        const subtask = this.store.subtasks.get(subtaskId);
        if (!subtask) throw notFound('subtask', subtaskId);
        if (requireTaskState !== undefined) {
          const task = this.store.tasks.get(subtask.taskId);
          if (task?.state !== requireTaskState) {
            throw new OrchestraError(
              ErrorCodes.InvalidState,
              `task ${subtask.taskId} is ${task?.state}, not ${requireTaskState}`,
            );
          }
        }
        return this.applySubtaskTransition(append, subtask, to, reason, payload);
      }),
    );
  }

  /** Writes the working fields of a subtask (never its state); no event, these changes are bookkeeping. */
  updateSubtask(subtaskId: string, fields: SubtaskFields): Promise<SubtaskRecord> {
    const owner = this.store.subtasks.get(subtaskId);
    if (!owner) return Promise.reject(notFound('subtask', subtaskId));
    return this.mutex.run(owner.taskId, () => {
      const updated = this.store.subtasks.update(subtaskId, fields);
      if (!updated) throw notFound('subtask', subtaskId);
      return updated;
    });
  }

  /**
   * Applies a finished review in one transaction: the `reviews` row, the next review round, the subtask's
   * move out of `in_review` and the events of all three, so that a crash or a user action in between can
   * neither leave a stored review on a subtask still waiting for one nor burn a round. `verdict` is the one
   * the core applies; `body` is the reviewer's own review.v1, kept as it came (`originalVerdict` is named in
   * the event when the core overrode the reviewer). `decide` picks the subtask's next state from its review
   * round as read inside the lock; `changes_requested` also starts the next round. Refused (InvalidState,
   * nothing written) unless the subtask is `in_review` and its task has not ended.
   */
  applyReview(input: {
    subtaskId: string;
    runId: string;
    verdict: ReviewV1['verdict'];
    body: ReviewV1;
    reviewerAgent: string;
    decide: (round: number) => { to: 'approved' | 'changes_requested' | 'blocked'; reason: string };
  }): Promise<{ review: ReviewRecord; subtask: SubtaskRecord }> {
    const owner = this.store.subtasks.get(input.subtaskId);
    if (!owner) return Promise.reject(notFound('subtask', input.subtaskId));
    return this.mutex.run(owner.taskId, () =>
      this.publisher.transact((append) => {
        const subtask = this.store.subtasks.get(input.subtaskId);
        if (!subtask) throw notFound('subtask', input.subtaskId);
        const task = this.store.tasks.get(subtask.taskId);
        if (subtask.state !== 'in_review' || !task || TERMINAL_TASK_STATES.includes(task.state)) {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `subtask ${subtask.id} is ${subtask.state} (task ${task?.state}), not in_review`,
          );
        }
        const round = subtask.reviewRound;
        const { to, reason } = input.decide(round);
        const review: ReviewRecord = {
          id: newId(),
          subtaskId: subtask.id,
          runId: input.runId,
          round,
          verdict: input.verdict,
          body: input.body,
        };
        this.store.reviews.insert(review);
        append({
          taskId: subtask.taskId,
          runId: input.runId,
          type: 'review.completed',
          ts: this.clock.now(),
          payload: {
            reviewId: review.id,
            subtaskId: subtask.id,
            key: subtask.key,
            round,
            verdict: input.verdict,
            reviewerAgent: input.reviewerAgent,
            issues: input.body.issues.length,
            ...(input.body.verdict === input.verdict ? {} : { originalVerdict: input.body.verdict }),
          },
        });
        const current =
          to === 'changes_requested'
            ? (this.store.subtasks.update(subtask.id, { reviewRound: round + 1 }) as SubtaskRecord)
            : subtask;
        const moved = this.applySubtaskTransition(append, current, to, reason, {
          reviewId: review.id,
          runId: input.runId,
          reviewerAgent: input.reviewerAgent,
          round,
        });
        return { review, subtask: moved };
      }),
    );
  }

  /** Stores the next plan version; the previous `proposed` one becomes `superseded`. */
  savePlan(
    taskId: string,
    body: PlanV1,
    authorAgent: string,
    baseVersion?: number,
    /** Advisory findings of plan validation (such as path overlaps), kept in the `plan.proposed` event. */
    warnings?: unknown,
  ): Promise<PlanRecord> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const task = this.store.tasks.get(taskId);
        if (!task) throw notFound('task', taskId);
        if (task.state === 'completed' || task.state === 'cancelled' || task.state === 'failed') {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `task ${taskId} is ${task.state}; its plan is frozen`,
          );
        }
        const plans = this.store.plans.listByTask(taskId);
        const latest = plans.at(-1)?.version ?? 0;
        if (baseVersion !== undefined && baseVersion !== latest) {
          throw new OrchestraError(
            ErrorCodes.VersionConflict,
            `plan of task ${taskId} is at version ${latest}, not ${baseVersion}`,
            { currentVersion: latest },
          );
        }
        for (const plan of plans) {
          if (plan.status === 'proposed') this.store.plans.update(plan.id, { status: 'superseded' });
        }
        const record: PlanRecord = {
          id: newId(),
          taskId,
          version: latest + 1,
          authorAgent,
          body,
          status: 'proposed',
          createdAt: this.clock.now(),
        };
        this.store.plans.insert(record);
        append({
          taskId,
          type: 'plan.proposed',
          ts: record.createdAt,
          payload: {
            planId: record.id,
            version: record.version,
            authorAgent,
            ...(warnings === undefined ? {} : { warnings }),
          },
        });
        return record;
      }),
    );
  }

  /**
   * Approves a proposed plan, materialises its subtasks (roots become `ready`) and starts the task.
   * `client` is the approving connection; it is absent when the planner auto-approves.
   */
  approvePlan(taskId: string, version: number, client?: ClientRef): Promise<void> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const task = this.store.tasks.get(taskId);
        if (!task) throw notFound('task', taskId);
        if (task.state !== 'awaiting_plan_approval' && task.state !== 'running') {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            `task ${taskId} is ${task.state}, not awaiting_plan_approval or running`,
          );
        }
        const plan = this.store.plans.listByTask(taskId).find((p) => p.version === version);
        if (!plan) throw notFound('plan version', `${version} of task ${taskId}`);
        if (plan.status === 'superseded') {
          throw new OrchestraError(ErrorCodes.VersionConflict, `plan version ${version} was superseded`);
        }
        if (plan.status === 'approved') {
          throw new OrchestraError(ErrorCodes.InvalidState, `plan version ${version} is already approved`);
        }
        const checked = validatePlan(plan.body);
        const errors = checked.ok ? validatePlanSemantics(plan.body).errors : checked.errors;
        if (errors.length > 0) {
          throw new OrchestraError(ErrorCodes.PlanInvalid, `plan version ${version} is invalid`, { errors });
        }

        this.store.plans.update(plan.id, {
          status: 'approved',
          approvedByKind: client?.clientKind ?? null,
          approvedByName: client?.clientName ?? null,
        });
        append({
          taskId,
          type: 'plan.approved',
          ts: this.clock.now(),
          payload: {
            planId: plan.id,
            version,
            subtaskCount: plan.body.subtasks.length,
            ...(client ? { clientKind: client.clientKind } : {}),
            ...(client?.clientName ? { clientName: client.clientName } : {}),
          },
        });

        const existingSubtasks = this.store.subtasks.listByTask(taskId);
        const existingByKey = new Map(existingSubtasks.map((s) => [s.key, s]));

        const ids = new Map(
          plan.body.subtasks.map((s) => [s.key, existingByKey.get(s.key)?.id ?? newId()]),
        );
        const idOf = (key: string) => ids.get(key) as string;
        for (const s of plan.body.subtasks) {
          if (existingByKey.has(s.key)) continue;
          this.store.subtasks.insert({
            id: idOf(s.key),
            taskId,
            planId: plan.id,
            key: s.key,
            title: s.title,
            spec: { description: s.description, paths: s.paths, acceptance: s.acceptance },
            state: 'pending',
            ...(s.preferredAgent ? { assignedAgent: s.preferredAgent } : {}),
            // `<prefix><task>/<key>` cannot coexist with the integration branch `<prefix><task>` in git.
            branch: `${this.branchPrefix}${taskId}-${s.key}`,
            reviewRound: 0,
          });
        }
        for (const s of plan.body.subtasks) {
          if (existingByKey.has(s.key)) continue;
          for (const dep of new Set(s.dependsOn)) {
            const depId = idOf(dep);
            if (depId) this.store.subtasks.addDependency(idOf(s.key), depId);
          }
        }
        for (const s of plan.body.subtasks) {
          if (existingByKey.has(s.key)) continue;
          const subtaskId = idOf(s.key);
          const deps = this.store.subtasks.get(subtaskId)?.dependsOn ?? [];
          const allMerged = deps.every((depId) => {
            const st = this.store.subtasks.get(depId)?.state;
            return st === 'merged' || st === 'skipped';
          });
          if (allMerged) {
            const subtask = this.store.subtasks.get(subtaskId) as SubtaskRecord;
            this.applySubtaskTransition(append, subtask, 'ready', 'no dependencies or dependencies satisfied');
          }
        }
        if (task.state === 'awaiting_plan_approval') {
          this.applyTaskTransition(append, task, 'running', 'plan approved', { planVersion: version });
        }
      }),
    );
  }

  /** Moves every `pending` subtask whose dependencies are all `merged` or `skipped` to `ready`. */
  markDependentsReady(taskId: string): Promise<SubtaskRecord[]> {
    return this.mutex.run(taskId, () =>
      this.publisher.transact((append) => {
        const all = this.store.subtasks.listByTask(taskId);
        const done = new Set(
          all.filter((s) => s.state === 'merged' || s.state === 'skipped').map((s) => s.id),
        );
        return all
          .filter((s) => s.state === 'pending' && s.dependsOn.every((d) => done.has(d)))
          .map((s) => this.applySubtaskTransition(append, s, 'ready', 'dependencies merged'));
      }),
    );
  }

  /** `progress: true` adds the progress summary to `task`; internal callers leave it off (they never read it). */
  getTask(taskId: string, opts: { progress?: boolean } = {}): TaskDetail {
    const task = this.store.tasks.get(taskId);
    if (!task) throw notFound('task', taskId);
    const subtasks = this.store.subtasks.listByTask(taskId);
    const runs = this.store.runs.listByTask(taskId);
    return {
      task: this.record(task, opts.progress ? { subtasks, runs } : undefined),
      plans: this.store.plans.listByTask(taskId),
      subtasks,
      runs: runs.map(toRunRecord),
      reviews: this.store.reviews.listByTask(taskId),
    };
  }

  /** Newest first; pass the returned `nextCursor` back as `cursor` for the next page. */
  listTasks(input: ListTasksInput = {}): { items: TaskRecord[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_PAGE), 1), MAX_PAGE);
    const rows = this.store.tasks.list({ state: input.state, limit: limit + 1, before: input.cursor });
    const page = rows.slice(0, limit);
    const changes = this.legacyFailureChanges(page);
    return {
      items: page.map((row) =>
        this.record(
          row,
          {
            subtasks: this.store.subtasks.listByTask(row.id),
            runs: this.store.runs.listByTask(row.id),
          },
          changes.get(row.id) ?? [],
        ),
      ),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  private applyTaskTransition(
    append: Append,
    task: TaskRow,
    to: TaskState,
    reason?: string,
    payload?: Record<string, unknown>,
    options: {
      /** Set by `continueTask` only: the one state this transition may take a `failed` task to. */
      continueTo?: TaskState;
    } = {},
  ): TaskRow {
    const from = task.state;
    const invalid = (why: string) =>
      new OrchestraError(ErrorCodes.InvalidState, `task ${task.id}: cannot go ${from} -> ${to}${why}`);
    if (!canTransitionTask(from, to)) throw invalid('');
    if (from === 'paused' && to !== 'cancelled' && to !== 'failed' && to !== task.pausedFrom) {
      throw invalid(` (it was paused from ${task.pausedFrom ?? 'an unknown state'})`);
    }
    // Leaving `failed` is allowed only from `continueTask`, and only to `failedFrom`.
    if (from === 'failed' && to !== options.continueTo) {
      throw invalid(' (only task.continue leaves failed, into the state it failed from)');
    }
    const ts = this.clock.now();
    const updated = this.store.tasks.update(task.id, {
      state: to,
      updatedAt: ts,
      pausedFrom: to === 'paused' ? from : null,
      // To `failed`: failedFrom = from === 'paused' ? task.pausedFrom : from, failedReason = reason.
      // Leaving `failed`: both set to null.
      failedFrom: to === 'failed' ? ((from === 'paused' ? task.pausedFrom : from) ?? null) : null,
      failedReason: to === 'failed' ? (reason ?? null) : null,
    }) as TaskRow;
    append({
      taskId: task.id,
      type: 'task.state_changed',
      ts,
      payload: { ...payload, from, to, ...(to === 'paused' ? { pausedFrom: from } : {}), reason },
    });
    return updated;
  }

  private applySubtaskTransition(
    append: Append,
    subtask: SubtaskRecord,
    to: SubtaskState,
    reason?: string,
    payload?: Record<string, unknown>,
    options: {
      /** Set by `continueTask` only: alone permits `cancelled → ready` and `in_review → ready`. */
      revive?: boolean;
    } = {},
  ): SubtaskRecord {
    const from = subtask.state;
    const revival =
      options.revive === true && to === 'ready' && (from === 'cancelled' || from === 'in_review');
    if (!revival && !canTransitionSubtask(from, to)) {
      throw new OrchestraError(ErrorCodes.InvalidState, `subtask ${subtask.id}: cannot go ${from} -> ${to}`);
    }
    const updated = this.store.subtasks.update(subtask.id, { state: to }) as SubtaskRecord;
    append({
      taskId: subtask.taskId,
      type: 'subtask.state_changed',
      ts: this.clock.now(),
      payload: { ...payload, subtaskId: subtask.id, key: subtask.key, from, to, reason },
    });
    return updated;
  }
}
