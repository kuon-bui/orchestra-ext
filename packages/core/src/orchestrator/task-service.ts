import { ErrorCodes, OrchestraError, validatePlan } from '@orchestra/protocol';
import type {
  ClientRef,
  CoreEvent,
  ModelPins,
  PlanRecord,
  PlanV1,
  ReviewRecord,
  ReviewV1,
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
import { resolvePins } from './model-pins.ts';
import type { PinContext, RawPins } from './model-pins.ts';
import { validatePlanSemantics } from './plan-validate.ts';
import { TERMINAL_TASK_STATES, canTransitionSubtask, canTransitionTask } from './state-machine.ts';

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

const notFound = (what: string, id: string) =>
  new OrchestraError(ErrorCodes.NotFound, `${what} ${id} not found`);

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
        if (existing) return toTaskRecord(existing);
      }
      // Before any git work, so a rejected pin leaves neither a task nor a branch.
      const models = await this.resolveModels(input.models, input.plannerAgent);
      if (input.plannerAgent && models?.plan?.agent && models.plan.agent !== input.plannerAgent) {
        throw new OrchestraError(
          ErrorCodes.InvalidParams,
          `plan pin agent "${models.plan.agent}" differs from plannerAgent "${input.plannerAgent}"`,
          { pinAgent: models.plan.agent, plannerAgent: input.plannerAgent },
        );
      }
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
      return toTaskRecord(row);
    };
    // Serialising per request id makes concurrent retries of one request converge on a single task.
    return input.clientRequestId === undefined
      ? create()
      : this.mutex.run(`create:${input.clientRequestId}`, create);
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
        return toTaskRecord(this.applyTaskTransition(append, task, to, reason, payload));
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
        return toTaskRecord(
          this.applyTaskTransition(append, task, to, options.reason ?? 'resumed', {
            ...(mergedBudget ? { budget: mergedBudget } : {}),
          }),
        );
      });
    });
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
        return toTaskRecord(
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

  getTask(taskId: string): TaskDetail {
    const task = this.store.tasks.get(taskId);
    if (!task) throw notFound('task', taskId);
    return {
      task: toTaskRecord(task),
      plans: this.store.plans.listByTask(taskId),
      subtasks: this.store.subtasks.listByTask(taskId),
      runs: this.store.runs.listByTask(taskId).map(toRunRecord),
      reviews: this.store.reviews.listByTask(taskId),
    };
  }

  /** Newest first; pass the returned `nextCursor` back as `cursor` for the next page. */
  listTasks(input: ListTasksInput = {}): { items: TaskRecord[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_PAGE), 1), MAX_PAGE);
    const rows = this.store.tasks.list({ state: input.state, limit: limit + 1, before: input.cursor });
    const page = rows.slice(0, limit);
    return {
      items: page.map(toTaskRecord),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  private applyTaskTransition(
    append: Append,
    task: TaskRow,
    to: TaskState,
    reason?: string,
    payload?: Record<string, unknown>,
  ): TaskRow {
    const from = task.state;
    const invalid = (why: string) =>
      new OrchestraError(ErrorCodes.InvalidState, `task ${task.id}: cannot go ${from} -> ${to}${why}`);
    if (!canTransitionTask(from, to)) throw invalid('');
    if (from === 'paused' && to !== 'cancelled' && to !== 'failed' && to !== task.pausedFrom) {
      throw invalid(` (it was paused from ${task.pausedFrom ?? 'an unknown state'})`);
    }
    const ts = this.clock.now();
    const updated = this.store.tasks.update(task.id, {
      state: to,
      updatedAt: ts,
      pausedFrom: to === 'paused' ? from : null,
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
  ): SubtaskRecord {
    const from = subtask.state;
    if (!canTransitionSubtask(from, to)) {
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
