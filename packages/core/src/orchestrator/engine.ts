import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { ConfigV1, CoreEvent, SubtaskState, TaskState } from '@orchestra/protocol';
import { createConfiguredRegistry } from '../agents/from-config.ts';
import type { AgentRegistry, AgentRegistryOptions } from '../agents/registry.ts';
import type { ConfigService } from '../config/watch.ts';
import type { PermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import type { Store } from '../store/index.ts';
import { createTranscriptWriter } from '../store/transcript.ts';
import type { TranscriptWriter } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import type { Clock } from '../util/clock.ts';
import type { EventBus, EventListener } from '../util/event-bus.ts';
import type { Logger } from '../util/log.ts';
import type { StatusSnapshot, WorkspaceManager } from '../workspace/workspace-manager.ts';
import { buildTaskFile } from './context-builder.ts';
import { ImplementFlow } from './implement-flow.ts';
import type { FlowEnd } from './implement-flow.ts';
import { Planner } from './planner.ts';
import { RunManager } from './run-manager.ts';
import { Scheduler } from './scheduler.ts';
import { TERMINAL_TASK_STATES } from './state-machine.ts';
import { TaskService } from './task-service.ts';

/** Reviews a subtask that reached `in_review` (Task 17); resolves once this round's verdict is applied. */
export type ReviewEngine = { review(subtaskId: string): Promise<void> };

/** Merges an `approved` subtask into the integration branch (Task 18). */
export type Integrator = { mergeSubtask(subtaskId: string): Promise<unknown> };

/** What the review engine and the integrator are built from. */
export type EngineModules = {
  store: Store;
  taskService: TaskService;
  registry: AgentRegistry;
  runManager: RunManager;
  scheduler: Scheduler;
  workspace: WorkspaceManager;
  config: () => ConfigV1;
  logger: Logger;
  clock: Clock;
};

export type EngineOptions = {
  store: Store;
  bus: EventBus;
  workspace: WorkspaceManager;
  configService: Pick<ConfigService, 'get' | 'onChange'>;
  broker: PermissionBroker;
  logger: Logger;
  clock?: Clock;
  transcripts?: (runId: string) => TranscriptWriter;
  reviewEngine: (modules: EngineModules) => ReviewEngine;
  integrator: (modules: EngineModules) => Integrator;
  /** Health probing of the agents; tests replace the probe so that no real agent is spawned for it. */
  registryOptions?: Pick<AgentRegistryOptions, 'probe' | 'healthTimeoutMs'>;
  /** Spec section 13 waits before retrying a rate-limited agent (default 30, 60, 120 s). */
  rateLimitDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

const ACTIVE_RUN_STATES = ['queued', 'starting', 'running'];
const MAIN_REPO_MODIFIED = 'main_repo_modified';

const isInvalidState = (error: unknown) =>
  error instanceof OrchestraError && error.code === ErrorCodes.InvalidState;

type StateChange = { from: string; to: string };

/**
 * Wires the orchestrator modules together and is the only place that sequences the spec section 8 steps:
 * it plans new tasks, ticks the scheduler whenever something may have freed a slot or readied a subtask,
 * runs the implement flow of each started subtask and hands the result on to review and merge.
 *
 * In-memory state (main-repo snapshots, agents excluded per subtask, the flows in progress) does not
 * survive a core restart: the snapshot of a running task is then retaken lazily before its next run, so
 * a change made to the main repo while the core was down goes unnoticed.
 */
export class Engine {
  readonly taskService: TaskService;
  readonly registry: AgentRegistry;
  readonly runManager: RunManager;
  readonly planner: Planner;
  readonly scheduler: Scheduler;
  private readonly options: EngineOptions;
  private readonly store: Store;
  private readonly logger: Logger;
  private readonly reviewEngine: ReviewEngine;
  private readonly integrator: Integrator;
  private readonly disposeRegistry: () => void;
  private disposeConfig: (() => void) | undefined;
  private readonly listener: EventListener = (event) => this.onEvent(event);

  /** Promises of work started from events, so `settled` can wait for all of it. */
  private readonly pending = new Set<Promise<unknown>>();
  private readonly planning = new Map<string, Promise<unknown>>();
  private readonly snapshots = new Map<string, Promise<StatusSnapshot>>();
  /** Subtasks whose flow (runs, then review and merge) is in progress, by task. */
  private readonly engaged = new Map<string, Set<string>>();
  private readonly excluded = new Map<string, Set<string>>();
  private readonly timeoutReassigned = new Set<string>();

  constructor(options: EngineOptions) {
    this.options = options;
    this.store = options.store;
    this.logger = options.logger;
    const { store, bus, workspace, configService, logger } = options;
    const clock = options.clock ?? systemClock;
    const config = () => configService.get().config;

    this.taskService = new TaskService({
      store,
      bus,
      clock,
      workspace,
      branchPrefix: config().git?.branchPrefix,
    });
    // The publisher makes agent.health_changed durable like every other event.
    const configured = createConfiguredRegistry(configService, {
      ...options.registryOptions,
      publisher: createEventPublisher(store, bus),
      clock,
      logger,
    });
    this.registry = configured.registry;
    this.disposeRegistry = configured.dispose;
    this.runManager = new RunManager({
      store,
      registry: this.registry.adapters(),
      broker: options.broker,
      transcripts: options.transcripts ?? ((runId) => createTranscriptWriter(workspace.repoPath, runId)),
      bus,
      logger,
      clock,
    });
    this.planner = new Planner({
      taskService: this.taskService,
      runManager: this.runManager,
      workspace,
      contextBuilder: { buildTaskFile },
      registry: this.registry,
      config,
      logger,
    });
    this.scheduler = new Scheduler({
      taskService: this.taskService,
      registry: this.registry,
      config,
      startSubtask: (subtaskId, agentId) => this.startSubtask(subtaskId, agentId),
      excludedAgents: (subtaskId) => [...(this.excluded.get(subtaskId) ?? [])],
      engagedSubtasks: (taskId) => this.engaged.get(taskId) ?? [],
      logger,
    });
    const modules: EngineModules = {
      store,
      taskService: this.taskService,
      registry: this.registry,
      runManager: this.runManager,
      scheduler: this.scheduler,
      workspace,
      config,
      logger,
      clock,
    };
    this.reviewEngine = options.reviewEngine(modules);
    this.integrator = options.integrator(modules);
  }

  /** Starts reacting to events and config reloads. */
  start(): void {
    this.options.bus.on('*', this.listener);
    this.disposeConfig = this.options.configService.onChange(() => this.tickRunningTasks());
  }

  /** Stops reacting; work already started goes on (await `settled` to wait for it). */
  dispose(): void {
    this.options.bus.off('*', this.listener);
    this.disposeConfig?.();
    this.disposeRegistry();
  }

  /** Resolves once every flow, plan and tick started so far, and whatever they started, has finished. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** Plans a `draft` task, or a `planning` one again (`task.start`); at most one planning per task at a time. */
  startTask(taskId: string): void {
    if (this.planning.has(taskId)) return;
    const run = this.planner
      .plan(taskId)
      .catch((error: unknown) =>
        this.logger.warn('engine: planning failed', { taskId, error: String(error) }),
      )
      .finally(() => this.planning.delete(taskId));
    this.planning.set(taskId, run);
    this.track(run);
  }

  /**
   * Scheduler contract (`StartSubtask`): moves the subtask to `in_progress` on `agentId` and starts its
   * first run, whose row exists when this resolves. Throws only before a run was started (the scheduler
   * then gives the agent's slot back); afterwards every failure ends as a subtask state. The slot is
   * released exactly once, when the agent's last run of the flow has ended.
   *
   * Task 17/18 hook: a fix run for `changes_requested` or a merge conflict comes through here too (the
   * caller acquires the slot); `conflictFix` makes a round-0 run a `fix`.
   */
  async startSubtask(
    subtaskId: string,
    agentId: string,
    options: { conflictFix?: boolean } = {},
  ): Promise<void> {
    const subtask = this.store.subtasks.get(subtaskId);
    if (!subtask) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    const { taskId } = subtask;
    await this.snapshotOf(taskId);
    // Inside the TaskService lock: a pause queued ahead of us wins and nothing changes.
    await this.taskService.transitionSubtask(
      subtaskId,
      'in_progress',
      `assigned to ${agentId}`,
      { agentId },
      'running',
    );
    this.engage(taskId, subtaskId);
    const flow = new ImplementFlow(
      {
        taskService: this.taskService,
        runManager: this.runManager,
        workspace: this.options.workspace,
        contextBuilder: { buildTaskFile },
        config: () => this.options.configService.get().config,
        mainRepoUnchanged: (id) => this.mainRepoUnchanged(id),
        sleep: this.options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        rateLimitDelaysMs: this.options.rateLimitDelaysMs,
        logger: this.logger,
      },
      { taskId, subtaskId, agentId, conflictFix: options.conflictFix },
    );
    try {
      await this.taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
      await flow.start();
    } catch (error) {
      this.disengage(taskId, subtaskId);
      await this.abandonStart(taskId, subtaskId, error);
      throw error;
    }

    this.track(
      (async () => {
        let end: FlowEnd;
        try {
          end = await flow.finish();
        } finally {
          this.registry.release(agentId);
        }
        await this.afterFlow(taskId, subtaskId, agentId, end);
      })()
        .catch((error: unknown) =>
          this.logger.error('engine: subtask flow failed', { taskId, subtaskId, error: String(error) }),
        )
        .finally(() => {
          this.disengage(taskId, subtaskId);
          this.tick(taskId);
        }),
    );
  }

  /**
   * Task 17 hook (reviewer runs): true while the main repo matches the task's start snapshot; otherwise
   * the task fails with `main_repo_modified` (its active runs are cancelled) and this returns false.
   */
  async guardMainRepo(taskId: string): Promise<boolean> {
    if (await this.mainRepoUnchanged(taskId).catch(() => false)) return true;
    await this.failTask(taskId, MAIN_REPO_MODIFIED);
    return false;
  }

  private onEvent(event: CoreEvent): void {
    const taskId = event.taskId;
    switch (event.type) {
      case 'task.created':
        if (taskId) this.startTask(taskId);
        return;
      case 'task.state_changed':
        if (taskId) this.onTaskStateChanged(taskId, event.payload as StateChange);
        return;
      case 'plan.approved':
        if (!taskId) return;
        // The baseline for the main-repo guard: the task starts running now.
        void this.snapshotOf(taskId).catch(() => {});
        this.tick(taskId);
        return;
      case 'subtask.state_changed': {
        if (!taskId) return;
        const to = (event.payload as StateChange).to as SubtaskState;
        if (to === 'merged' || to === 'skipped') {
          // Task 18 hook: once every subtask is merged or skipped, integration starts from here.
          this.track(
            this.taskService
              .markDependentsReady(taskId)
              .catch((error: unknown) =>
                this.logger.warn('engine: could not ready dependents', { taskId, error: String(error) }),
              )
              .finally(() => this.tick(taskId)),
          );
        } else if (to === 'failed') {
          this.tick(taskId);
        }
        return;
      }
      case 'run.ended':
        if (taskId) this.tick(taskId);
        return;
      case 'agent.health_changed':
        this.tickRunningTasks();
        return;
      default:
        return;
    }
  }

  private onTaskStateChanged(taskId: string, { from, to }: StateChange): void {
    if (TERMINAL_TASK_STATES.includes(to as TaskState)) {
      this.snapshots.delete(taskId);
      this.forgetSubtasks(taskId);
      if (to === 'cancelled' || to === 'failed') this.track(this.cancelActiveRuns(taskId));
      return;
    }
    if (from !== 'paused') return;
    if (to === 'planning') this.startTask(taskId);
    if (to === 'running') this.resume(taskId);
  }

  /** After a pause: review and merge what finished meanwhile, then schedule again. */
  private resume(taskId: string): void {
    const engaged = this.engaged.get(taskId);
    for (const subtask of this.taskService.getTask(taskId).subtasks) {
      if (engaged?.has(subtask.id)) continue;
      if (subtask.state === 'in_review' || subtask.state === 'approved') {
        this.engage(taskId, subtask.id);
        this.track(
          this.reviewAndMerge(taskId, subtask.id)
            .catch((error: unknown) =>
              this.logger.error('engine: review after resume failed', {
                subtaskId: subtask.id,
                error: String(error),
              }),
            )
            .finally(() => {
              this.disengage(taskId, subtask.id);
              this.tick(taskId);
            }),
        );
      }
    }
    this.tick(taskId);
  }

  private async afterFlow(taskId: string, subtaskId: string, agentId: string, end: FlowEnd): Promise<void> {
    switch (end.kind) {
      case 'reported':
        if (TERMINAL_TASK_STATES.includes(this.taskService.getTask(taskId).task.state)) {
          await this.settleSubtask(subtaskId, 'cancelled', 'task ended');
          return;
        }
        await this.taskService.transitionSubtask(subtaskId, 'in_review', 'implementation reported', {
          runId: end.runId,
          agentId,
        });
        await this.reviewAndMerge(taskId, subtaskId);
        return;
      case 'reassign':
        await this.reassign(taskId, subtaskId, agentId, end.reason);
        return;
      case 'failed':
        await this.settleSubtask(subtaskId, 'failed', end.reason);
        return;
      case 'not_authenticated':
        await this.pauseForLogin(taskId, subtaskId, agentId);
        return;
      case 'interrupted': {
        const state = this.taskService.getTask(taskId).task.state;
        // A paused task picks the subtask up again from its last commit when it resumes.
        await this.settleSubtask(
          subtaskId,
          TERMINAL_TASK_STATES.includes(state) ? 'cancelled' : 'ready',
          `task ${state}`,
        );
        return;
      }
      case 'main_repo_modified':
        await this.failTask(taskId, MAIN_REPO_MODIFIED);
        await this.settleSubtask(subtaskId, 'failed', MAIN_REPO_MODIFIED);
        return;
    }
  }

  /**
   * Review, then merge when approved. Task 17 hook: the review engine acquires and releases its reviewer's
   * registry slot itself and calls `guardMainRepo` after its runs.
   */
  private async reviewAndMerge(taskId: string, subtaskId: string): Promise<void> {
    const running = () => this.taskService.getTask(taskId).task.state === 'running';
    const state = () => this.store.subtasks.get(subtaskId)?.state;
    if (running() && state() === 'in_review') await this.reviewEngine.review(subtaskId);
    if (running() && state() === 'approved') await this.integrator.mergeSubtask(subtaskId);
  }

  /** Spec section 13: hand the subtask to another implementer, or fail it when none is left. */
  private async reassign(
    taskId: string,
    subtaskId: string,
    agentId: string,
    reason: 'timed_out' | 'rate_limited',
  ): Promise<void> {
    // A timeout is retried once with another agent; a second one fails the subtask.
    if (reason === 'timed_out' && this.timeoutReassigned.has(subtaskId)) {
      await this.settleSubtask(subtaskId, 'failed', reason);
      return;
    }
    let excluded = this.excluded.get(subtaskId);
    if (!excluded) this.excluded.set(subtaskId, (excluded = new Set()));
    excluded.add(agentId);
    if (this.scheduler.implementerAvailability(taskId, subtaskId) === 'block') {
      await this.settleSubtask(subtaskId, 'failed', reason);
      return;
    }
    if (reason === 'timed_out') this.timeoutReassigned.add(subtaskId);
    await this.settleSubtask(subtaskId, 'ready', `${reason} on ${agentId}; reassigning`);
  }

  /** Spec section 13: pause the task with the login hint; the subtask runs again after the resume. */
  private async pauseForLogin(taskId: string, subtaskId: string, agentId: string): Promise<void> {
    const hint = this.registry.config(agentId)?.hint ?? `Sign in to the ${agentId} CLI.`;
    try {
      await this.taskService.transitionTask(taskId, 'paused', `not_authenticated: ${agentId}. ${hint}`, {
        agentId,
        hint,
      });
    } catch (error) {
      if (!isInvalidState(error)) throw error;
    }
    // After the pause, so that no tick can start the subtask again in between.
    await this.settleSubtask(subtaskId, 'ready', `waiting for ${agentId} to be signed in`);
  }

  private async failTask(taskId: string, reason: string): Promise<void> {
    try {
      await this.taskService.transitionTask(taskId, 'failed', reason);
    } catch (error) {
      if (!isInvalidState(error)) throw error;
    }
  }

  /** Moves an `in_progress` subtask on; a subtask someone else already moved is left alone. */
  private async settleSubtask(subtaskId: string, to: SubtaskState, reason: string): Promise<void> {
    if (this.store.subtasks.get(subtaskId)?.state !== 'in_progress') return;
    try {
      await this.taskService.transitionSubtask(subtaskId, to, reason);
    } catch (error) {
      if (!isInvalidState(error)) throw error;
    }
  }

  /** startSubtask failed before a run started: back to `ready` if the task stopped, else `failed`. */
  private async abandonStart(taskId: string, subtaskId: string, error: unknown): Promise<void> {
    const running = this.taskService.getTask(taskId).task.state === 'running';
    const message = error instanceof Error ? error.message : String(error);
    try {
      await this.settleSubtask(
        subtaskId,
        running ? 'failed' : 'ready',
        running ? `start_failed: ${message}` : 'task not running',
      );
    } catch (e) {
      this.logger.error('engine: could not undo a failed start', { subtaskId, error: String(e) });
    }
  }

  private async cancelActiveRuns(taskId: string): Promise<void> {
    const active = this.store.runs.listByTask(taskId).filter((r) => ACTIVE_RUN_STATES.includes(r.state));
    await Promise.all(active.map((r) => this.runManager.cancel(r.id)));
  }

  private snapshotOf(taskId: string): Promise<StatusSnapshot> {
    let snapshot = this.snapshots.get(taskId);
    if (!snapshot) {
      snapshot = this.options.workspace.statusSnapshot();
      this.snapshots.set(taskId, snapshot);
      // A failed snapshot is taken again next time rather than cached.
      snapshot.catch(() => {
        if (this.snapshots.get(taskId) === snapshot) this.snapshots.delete(taskId);
      });
    }
    return snapshot;
  }

  private async mainRepoUnchanged(taskId: string): Promise<boolean> {
    return this.options.workspace.mainRepoUnchanged(await this.snapshotOf(taskId));
  }

  private tick(taskId: string): void {
    this.track(
      this.scheduler
        .tick(taskId)
        .catch((error: unknown) =>
          this.logger.error('engine: scheduler tick failed', { taskId, error: String(error) }),
        ),
    );
  }

  private tickRunningTasks(): void {
    for (const task of this.store.tasks.list({ state: 'running' })) this.tick(task.id);
  }

  private engage(taskId: string, subtaskId: string): void {
    let set = this.engaged.get(taskId);
    if (!set) this.engaged.set(taskId, (set = new Set()));
    set.add(subtaskId);
  }

  private disengage(taskId: string, subtaskId: string): void {
    const set = this.engaged.get(taskId);
    set?.delete(subtaskId);
    if (set?.size === 0) this.engaged.delete(taskId);
  }

  private forgetSubtasks(taskId: string): void {
    for (const subtask of this.store.subtasks.listByTask(taskId)) {
      this.excluded.delete(subtask.id);
      this.timeoutReassigned.delete(subtask.id);
    }
  }

  private track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    const forget = () => void this.pending.delete(promise);
    promise.then(forget, forget);
  }
}
