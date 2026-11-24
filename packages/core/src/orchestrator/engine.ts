import { existsSync } from 'node:fs';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type {
  ClientRef,
  ConfigV1,
  CoreEvent,
  ModelPins,
  ReviewDecision,
  RunKind,
  SubtaskState,
  TaskBudget,
  TaskRecord,
  TaskState,
} from '@orchestra/protocol';
import { createConfiguredRegistry } from '../agents/from-config.ts';
import type { AgentRegistry, AgentRegistryOptions } from '../agents/registry.ts';
import type { LoadedConfig } from '../config/load.ts';
import type { ConfigService } from '../config/watch.ts';
import type { PermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { Store } from '../store/index.ts';
import { createTranscriptWriter } from '../store/transcript.ts';
import type { TranscriptWriter } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import type { Clock } from '../util/clock.ts';
import type { EventBus, EventListener } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import type { Logger } from '../util/log.ts';
import { createKeyedMutex } from '../util/mutex.ts';
import type { StatusSnapshot, WorkspaceManager } from '../workspace/workspace-manager.ts';
import { createBudgetTracker } from '../policy/budget-tracker.ts';
import type { BudgetTracker } from '../policy/budget-tracker.ts';
import { buildTaskFile } from './context-builder.ts';
import { ImplementFlow } from './implement-flow.ts';
import type { FlowEnd } from './implement-flow.ts';
import { createIntegrator } from './integrator.ts';
import { checkClearModels } from './model-pins.ts';
import { ModelSelector } from './model-selector.ts';
import { Planner } from './planner.ts';
import { clearPlanWorkspace } from './recovery.ts';
import { createReviewEngine } from './review-engine.ts';
import { RunManager } from './run-manager.ts';
import { NO_AGENT_REASON, Scheduler } from './scheduler.ts';
import {
  MAIN_REPO_MODIFIED,
  TASK_ENDED_REASON,
  TERMINAL_SUBTASK_STATES,
  TERMINAL_TASK_STATES,
  interruptedReason,
} from './state-machine.ts';
import { TaskService } from './task-service.ts';

/** Reviews a subtask that reached `in_review` (Task 17); resolves once this round's verdict is applied. */
export type ReviewEngine = { review(subtaskId: string): Promise<void> };

export type MergeOutcome =
  | { kind: 'merged'; commit: string }
  /** `git merge-tree` found conflicts; nothing was merged. */
  | { kind: 'conflict'; conflicts: string[] }
  /** Nothing was done: the subtask is no longer `approved` or the task no longer `running`. */
  | { kind: 'skipped' };

/** Merges subtasks into the integration branch and verifies the result (Task 18). */
export type Integrator = {
  /** Merges an `approved` subtask; a conflict is left to the Engine, which starts the fix run. */
  mergeSubtask(subtaskId: string): Promise<MergeOutcome>;
  /**
   * Spec sections 7 and 8: once every subtask is `merged` or `skipped`, the task goes `integrating` and the
   * verify commands run (with integrate_fix runs in between) until it reaches `awaiting_user_review`. Picks
   * an `integrating` task up again (resume). Does nothing for a task that is not ready; never runs twice at
   * once for a task. Resolves when this round of integration is over.
   */
  integrate?(taskId: string): Promise<void>;
};

/** What the review engine and the integrator are built from. */
export type EngineModules = {
  store: Store;
  taskService: TaskService;
  registry: AgentRegistry;
  runManager: RunManager;
  scheduler: Scheduler;
  selector?: ModelSelector;
  workspace: WorkspaceManager;
  config: () => ConfigV1;
  /** The config with its trust state (`untrustedVerify`). */
  loadedConfig: () => LoadedConfig;
  broker: PermissionBroker;
  /** Durable events (`integration.result`). */
  publisher: EventPublisher;
  logger: Logger;
  clock: Clock;
  /** Aborted as soon as the task leaves `state` (already aborted when it is not in it). */
  signalWhile: (taskId: string, state: TaskState) => AbortSignal;
  /** True while the main repo matches the task's start snapshot; otherwise the task fails (Task 17). */
  guardMainRepo: (taskId: string) => Promise<boolean>;
  /**
   * Reserves a slot of `agentId` for a run, waiting while the agent is at its `maxConcurrent`. False once
   * the task stopped running, `stillWanted` turned false or the agent is not configured (nothing reserved).
   * Whoever got the slot releases it exactly once.
   */
  acquireSlot: (agentId: string, taskId: string, stillWanted?: () => boolean) => Promise<boolean>;
  /**
   * True for a run the engine cancelled because its task paused (a budget pause): the run was cut short, it
   * did not fail, whatever state the task is in by the time its outcome is looked at.
   */
  cancelledByPause: (runId: string) => boolean;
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
  /** Defaults to the real ReviewEngine; tests may stand in for it. */
  reviewEngine?: (modules: EngineModules) => ReviewEngine;
  /** Defaults to the real Integrator; tests may stand in for it. */
  integrator?: (modules: EngineModules) => Integrator;
  /** Health probing of the agents; tests replace the probe so that no real agent is spawned for it. */
  registryOptions?: Pick<AgentRegistryOptions, 'probe' | 'healthTimeoutMs' | 'wanted'>;
  /** Spec section 13 waits before retrying a rate-limited agent (default 30, 60, 120 s). */
  rateLimitDelaysMs?: readonly number[];
  /** Waits `ms`; must resolve early once `signal` aborts (the task stopped running). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Budget tracker; defaults to the real BudgetTracker; tests may stand in for it. */
  budgetTracker?: BudgetTracker;
};

const ACTIVE_RUN_STATES = ['queued', 'starting', 'running'];
/** How often a run that needs a busy agent looks for a free slot. */
const SLOT_POLL_MS = 250;
/** Most changed paths a `main_repo_modified` failure event carries. */
const MAX_CHANGED_FILES = 50;
/** Blocked subtask reason: the implementer's fix runs did not resolve its merge conflicts. */
export const MERGE_CONFLICT_REASON = 'merge_conflict';
/** Fix runs a subtask gets for merge conflicts before it is blocked. */
export const MAX_CONFLICT_FIXES = 2;
/** How long `continueTask` waits for the flows of the failed task to wind down. */
const WIND_DOWN_MS = 30_000;

export type ContinueTaskOptions = {
  /** Plans the task from now on instead of its planner (a continue into planning plans with it). */
  plannerAgent?: string;
  /** Pins as the user wrote them, validated like `task.create`'s and merged per run kind into the task's. */
  models?: ModelPins;
  /** Run kinds whose stored pins are removed before `models` is merged (spec §8). */
  clearModels?: RunKind[];
  /** Merged into the task's budget; needed when the money or tokens spent already reach a limit. */
  budget?: TaskBudget;
  /** The user saw the changed files of a `main_repo_modified` failure and takes the main repo as it is now. */
  confirmMainRepo?: boolean;
  /** The connection that asked to continue. */
  client?: ClientRef;
};

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isInvalidState = (error: unknown) =>
  error instanceof OrchestraError && error.code === ErrorCodes.InvalidState;

type StateChange = { from: string; to: string };

/** Subtasks whose next step (review, fix run, merge) was cut short by a pause and is taken up on resume. */
const RESUMABLE_SUBTASK_STATES: readonly SubtaskState[] = ['in_review', 'changes_requested', 'approved'];

/**
 * Wires the orchestrator modules together and is the only place that sequences the spec section 8 steps:
 * it plans new tasks, ticks the scheduler whenever something may have freed a slot or readied a subtask,
 * runs the implement flow of each started subtask and hands the result on to review and merge.
 *
 * Main-repo guard: the baseline snapshot is taken before planning and taken again when the plan is
 * approved and when a paused task resumes (the user may commit while the task waits for them); every
 * planner and implement run is checked against it. A run still in flight at a resume is checked against
 * the new baseline, so a change it made before the resume goes unnoticed.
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
  readonly selector: ModelSelector;
  readonly budgetTracker: BudgetTracker;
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
  /**
   * Subtasks whose flow (runs, then review and merge) is in progress, by task, with the number of flows:
   * a reassigned subtask's next flow can start before the previous one has finished its bookkeeping.
   */
  private readonly engaged = new Map<string, Map<string, number>>();
  /** By `<task>|<state>`: aborted when the task leaves that state (rate-limit waits, verify commands). */
  private readonly stopSignals = new Map<string, AbortController>();
  /** Fix runs started for merge conflicts, by subtask. */
  private readonly conflictRounds = new Map<string, number>();
  private readonly excluded = new Map<string, Set<string>>();
  private readonly timeoutReassigned = new Set<string>();
  /** Runs cancelled by a budget pause (see `EngineModules.cancelledByPause`), by task. */
  private readonly pauseCancelledRuns = new Map<string, Set<string>>();
  /**
   * Subtasks a resume left alone because a flow of theirs was still winding down: that flow may have seen
   * the task paused and stopped, so the subtask is taken up when its last flow ends (`endFlow`).
   */
  private readonly resumeWhenFree = new Set<string>();
  /** The cleanup (runs cancelled, worktrees removed) of a task that just ended, by task. */
  private readonly cleanups = new Map<string, Promise<void>>();
  private readonly decideMutex = createKeyedMutex();
  private readonly continueMutex = createKeyedMutex();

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
      modelPins: async () => {
        await this.registry.ensureHealth();
        return {
          agents: (id) => this.registry.config(id),
          ids: () => this.registry.ids(),
          models: (id) => this.registry.models(id),
          requireDifferentReviewer: config().orchestration?.requireDifferentReviewer ?? true,
        };
      },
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
    this.budgetTracker =
      options.budgetTracker ??
      createBudgetTracker({
        store,
        publisher: createEventPublisher(store, bus),
        taskService: this.taskService,
        clock,
        config,
        logger,
      });
    this.runManager = new RunManager({
      store,
      registry: this.registry.adapters(),
      broker: options.broker,
      transcripts: options.transcripts ?? ((runId) => createTranscriptWriter(workspace.repoPath, runId)),
      bus,
      logger,
      clock,
      budgetTracker: this.budgetTracker,
    });
    this.selector = new ModelSelector({
      clock,
      cooldownMs: () => (config().limits?.modelCooldownSec ?? 600) * 1000,
    });
    this.registry.setCooldownView((agentId, model) => this.selector.cooldownUntil(agentId, model));
    this.planner = new Planner({
      taskService: this.taskService,
      runManager: this.runManager,
      workspace,
      contextBuilder: { buildTaskFile },
      registry: this.registry,
      config,
      selector: this.selector,
      guard: (taskId) => this.guardMainRepo(taskId),
      logger,
    });
    this.scheduler = new Scheduler({
      taskService: this.taskService,
      registry: this.registry,
      config,
      selector: this.selector,
      taskModels: (taskId) => store.tasks.get(taskId)?.models,
      startSubtask: (subtaskId, agentId) => this.startSubtask(subtaskId, agentId),
      excludedAgents: (subtaskId) => [...(this.excluded.get(subtaskId) ?? [])],
      engagedSubtasks: (taskId) => this.engaged.get(taskId)?.keys() ?? [],
      logger,
    });
    const modules: EngineModules = {
      store,
      taskService: this.taskService,
      registry: this.registry,
      runManager: this.runManager,
      scheduler: this.scheduler,
      selector: this.selector,
      workspace,
      config,
      loadedConfig: () => configService.get(),
      broker: options.broker,
      publisher: createEventPublisher(store, bus),
      logger,
      clock,
      signalWhile: (taskId, state) => this.signalWhile(taskId, state),
      guardMainRepo: (taskId) => this.guardMainRepo(taskId),
      acquireSlot: (agentId, taskId, stillWanted) => this.acquireSlot(agentId, taskId, stillWanted),
      cancelledByPause: (runId) => this.cancelledByPause(runId),
    };
    this.reviewEngine = (options.reviewEngine ?? createReviewEngine)(modules);
    this.integrator = (options.integrator ?? createIntegrator)(modules);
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
    this.budgetTracker.dispose();
  }

  /** Resolves once every flow, plan and tick started so far, and whatever they started, has finished. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** Plans a `draft` task, or a `planning` one again (`task.start`); at most one planning per task at a time. */
  startTask(taskId: string): void {
    if (this.planning.has(taskId)) return;
    const run = this.planWithBaseline(taskId)
      .catch((error: unknown) =>
        this.logger.warn('engine: planning failed', { taskId, error: String(error) }),
      )
      .finally(() => this.planning.delete(taskId));
    this.planning.set(taskId, run);
    this.track(run);
  }

  /**
   * The planner runs are guarded against the main repo as it was before planning. Only a task that is
   * about to be planned gets a new baseline: re-taking one for a task past planning would hide the
   * changes made since its own baseline (plan() then refuses that task anyway). Without a baseline the
   * guard cannot work, so the task fails rather than plans unchecked.
   */
  private async planWithBaseline(taskId: string): Promise<void> {
    const state = this.taskService.getTask(taskId).task.state;
    if (state === 'draft' || state === 'planning') {
      try {
        await this.retakeSnapshot(taskId, 'planning');
      } catch (error) {
        await this.failTask(taskId, `main_repo_unchecked: ${messageOf(error)}`);
        return;
      }
    }
    await this.planner.plan(taskId);
  }

  /**
   * Scheduler contract (`StartSubtask`): moves the subtask to `in_progress` on `agentId` and starts its
   * first run, whose row exists when this resolves. Throws only before a run was started (the scheduler
   * then gives the agent's slot back); afterwards every failure ends as a subtask state. The slot is
   * released exactly once, when the agent's last run of the flow has ended.
   *
   * A fix run for `changes_requested` or a merge conflict (`startFix`) comes through here too (the caller
   * acquires the slot); `conflictFix` makes it resolve the conflicts of merging the integration branch.
   */
  async startSubtask(
    subtaskId: string,
    agentId: string,
    options: { conflictFix?: { conflicts: string[]; round: number } } = {},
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
        selector: this.selector,
        registry: this.registry,
        taskModels: (id) => this.store.tasks.get(id)?.models,
        mainRepoUnchanged: (id) => this.mainRepoUnchanged(id),
        cancelledByPause: (runId) => this.cancelledByPause(runId),
        sleep: (ms) => this.sleepWhileRunning(taskId, ms),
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
        const saved = flow.savedChanges;
        await this.afterFlow(
          taskId,
          subtaskId,
          agentId,
          end,
          saved.length > 0 ? { savedChanges: saved } : {},
        );
      })()
        .catch((error: unknown) => this.failStranded(taskId, subtaskId, error))
        .finally(() => this.endFlow(taskId, subtaskId)),
    );
  }

  /**
   * True while the main repo matches the task's start snapshot; otherwise the task fails with
   * `main_repo_modified` (its active runs are cancelled) and this returns false. The review engine calls it
   * after its runs.
   */
  async guardMainRepo(taskId: string): Promise<boolean> {
    if (await this.mainRepoUnchanged(taskId).catch(() => false)) return true;
    await this.failMainRepoModified(taskId);
    return false;
  }

  /**
   * Something threw after the runs (state handling, the review engine, the integrator): the subtask must
   * not stay stranded in a state nobody acts on, so a non-terminal one becomes `failed`.
   */
  private async failStranded(taskId: string, subtaskId: string, error: unknown): Promise<void> {
    this.logger.error('engine: subtask flow failed', { taskId, subtaskId, error: messageOf(error) });
    const state = this.store.subtasks.get(subtaskId)?.state;
    if (state === undefined || TERMINAL_SUBTASK_STATES.includes(state)) return;
    // Another flow of the subtask (a fix run started by this one) is running: it settles the subtask itself.
    if ((this.engaged.get(taskId)?.get(subtaskId) ?? 0) > 1) return;
    try {
      await this.taskService.transitionSubtask(
        subtaskId,
        'failed',
        `orchestrator_error: ${messageOf(error)}`,
      );
    } catch (e) {
      this.logger.error('engine: could not fail a stranded subtask', { subtaskId, error: messageOf(e) });
    }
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
        // The user may have committed while the plan waited for approval: the baseline starts afresh.
        this.retakeSnapshot(taskId, 'plan approved').catch(() => {});
        this.tick(taskId);
        return;
      case 'subtask.state_changed': {
        if (!taskId) return;
        const { from, to, subtaskId } = event.payload as StateChange & { subtaskId: string };
        if (to === 'ready' && (from === 'blocked' || from === 'failed')) {
          // A retry by the user starts with every implementer allowed again and with fresh health: an
          // agent marked unavailable may have been installed meanwhile. Expired first, so that no tick
          // in between blocks the subtask again on the old health.
          this.excluded.delete(subtaskId);
          this.timeoutReassigned.delete(subtaskId);
          this.conflictRounds.delete(subtaskId);
          this.registry.expireHealth();
          this.track(
            this.registry
              .refreshHealth()
              .catch((error: unknown) =>
                this.logger.warn('engine: health refresh failed', { taskId, error: messageOf(error) }),
              )
              .finally(() => this.tick(taskId)),
          );
        }
        if (to === 'merged' || to === 'skipped') {
          // The integrator neither readies dependents nor ticks: this is the one place that does.
          this.track(
            this.taskService
              .markDependentsReady(taskId)
              .catch((error: unknown) =>
                this.logger.warn('engine: could not ready dependents', { taskId, error: String(error) }),
              )
              .finally(() => {
                this.tick(taskId);
                // Once every subtask is merged or skipped, integration starts from here.
                this.integrate(taskId);
              }),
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

  private onTaskStateChanged(
    taskId: string,
    payload: StateChange & Record<string, unknown>,
  ): void {
    const { from, to, reason, metric } = payload;
    const key = `${taskId}|${from}`;
    this.stopSignals.get(key)?.abort();
    this.stopSignals.delete(key);
    if (TERMINAL_TASK_STATES.includes(to as TaskState)) {
      this.snapshots.delete(taskId);
      this.forgetSubtasks(taskId);
      this.pauseCancelledRuns.delete(taskId);
      const config = this.options.configService.get().config;
      const cleanup = (async () => {
        if (to === 'cancelled' || to === 'failed') await this.cancelActiveRuns(taskId);
        await this.cleanupTask(taskId, {
          keepBranches: config.git?.keepBranches ?? true,
          keepIntegration: to === 'completed',
          branchPrefix: config.git?.branchPrefix,
        });
      })();
      this.cleanups.set(taskId, cleanup);
      const forget = () => {
        if (this.cleanups.get(taskId) === cleanup) this.cleanups.delete(taskId);
      };
      cleanup.then(forget, forget);
      this.track(cleanup);
      return;
    }
    if (to === 'paused') {
      const isBudgetPause =
        metric !== undefined || (typeof reason === 'string' && reason.startsWith('budget_exceeded'));
      if (isBudgetPause) {
        this.track(this.cancelActiveRuns(taskId, { forPause: true }));
      }
      return;
    }
    if (from !== 'paused' && from !== 'failed') return;
    // A continue (`from: 'failed'`) is taken up like a resume; `continueTask` already pruned the stale
    // worktree registrations and cleared the plan workspace, and the worktrees are made again from the branches.
    this.budgetTracker.reset(taskId);
    const continued = from === 'failed';
    // A task that failed as a `draft` never got to plan (`main_repo_unchecked`): it is planned now.
    if (to === 'planning' || (continued && to === 'draft')) this.startTask(taskId);
    if (to === 'running') this.resume(taskId, continued ? 'continue' : 'resumed');
    if (to === 'integrating') {
      if (continued) this.retakeSnapshot(taskId, 'continue').catch(() => {});
      this.integrate(taskId);
    }
  }

  private async cleanupTask(
    taskId: string,
    options: { keepBranches?: boolean; keepIntegration?: boolean; branchPrefix?: string } = {},
  ): Promise<void> {
    try {
      await this.options.workspace.removeTaskWorktrees(taskId);
      await this.options.workspace.deleteTaskBranches(taskId, options);
    } catch (e) {
      this.logger.warn('engine: cleanup failed for task', { taskId, error: String(e) });
    }
  }

  async cancelTask(taskId: string): Promise<void> {
    await this.taskService.transitionTask(taskId, 'cancelled', 'user cancel');
  }

  resumeTask(taskId: string): void {
    this.resume(taskId);
  }

  /**
   * `task.continue` (P4 spec §5.3): takes a `failed` task back to the state it failed from, which the
   * engine then takes up like a resume (`onTaskStateChanged`). Before the state changes it waits for the
   * failure's flows and cleanup to end and refuses, changing nothing:
   * - InvalidState unless the task is `failed` with a known `failedFrom`;
   * - InvalidParams for pins `task.create` would refuse, for a `plannerAgent` that is unknown or lacks the
   *   planner role, and for a `clearModels` that is not a list of run
   *   kinds or names a kind that `models` pins anew;
   * - InvalidParams `confirm_main_repo` after `main_repo_modified` without `confirmMainRepo`, with the
   *   changed files from the failure event (`changedFilesUnknown` when they could not be listed);
   * - InvalidParams `budget_exceeded` when, with `budget` merged in, a limit is already reached;
   * - InvalidState `missing_branches` when, past planning, the integration branch or the branch of a
   *   subtask to revive is gone (nothing lost is redone).
   * Then it prunes stale worktree registrations and, for a continue into planning, clears the plan workspace.
   */
  continueTask(taskId: string, options: ContinueTaskOptions = {}): Promise<void> {
    return this.continueMutex.run(taskId, async () => {
      const failedTask = () => {
        const { task } = this.taskService.getTask(taskId);
        if (task.state !== 'failed' || task.failedFrom === undefined) {
          throw new OrchestraError(
            ErrorCodes.InvalidState,
            task.state !== 'failed'
              ? `task ${taskId} is ${task.state}, not failed`
              : `task ${taskId} has no recorded state it failed from`,
          );
        }
        return { task, to: task.failedFrom };
      };
      failedTask();
      await this.windDown(taskId);
      const { task, to } = failedTask();
      const plannerAgent = options.plannerAgent ?? task.plannerAgent;
      const models = await this.taskService.resolveTaskPins(options.models, plannerAgent);
      await this.taskService.assertPlannerAgent(options.plannerAgent);
      const clearModels =
        options.clearModels !== undefined ? checkClearModels(options.clearModels, models) : undefined;
      if (task.failedReason?.startsWith(MAIN_REPO_MODIFIED) && options.confirmMainRepo !== true) {
        const changedFiles = this.taskService.failurePayloadOf(taskId)?.['changedFiles'];
        throw new OrchestraError(
          ErrorCodes.InvalidParams,
          'confirm_main_repo',
          Array.isArray(changedFiles) ? { changedFiles } : { changedFiles: [], changedFilesUnknown: true },
        );
      }
      const exceeded = this.exceededBudget(taskId, options.budget);
      if (exceeded) throw new OrchestraError(ErrorCodes.InvalidParams, 'budget_exceeded', exceeded);
      const branches = await this.missingBranches(task, to);
      if (branches.length > 0) {
        throw new OrchestraError(ErrorCodes.InvalidState, 'missing_branches', { branches });
      }

      const { workspace, configService } = this.options;
      await workspace.pruneWorktrees();
      if (to === 'draft' || to === 'planning') {
        await clearPlanWorkspace(workspace, taskId, configService.get().config.git?.branchPrefix ?? 'orchestra/');
      }
      await this.taskService.continueTask(taskId, {
        ...(options.budget ? { budget: options.budget } : {}),
        ...(options.plannerAgent ? { plannerAgent: options.plannerAgent } : {}),
        ...(models ? { models } : {}),
        ...(clearModels ? { clearModels } : {}),
        ...(options.client ? { client: options.client } : {}),
      });
    });
  }

  /**
   * Waits for what the failure left running to end: the planning, the subtask flows (their runs were
   * cancelled; a flow still settling could otherwise move a revived subtask) and the cleanup that removes
   * the worktrees (it could otherwise remove one made again).
   */
  private async windDown(taskId: string): Promise<void> {
    await this.planning.get(taskId);
    for (let waited = 0; this.engaged.has(taskId); waited += SLOT_POLL_MS) {
      if (waited >= WIND_DOWN_MS) {
        throw new OrchestraError(ErrorCodes.InvalidState, `task ${taskId} is still winding down; try again`);
      }
      await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
    }
    await this.cleanups.get(taskId)?.catch(() => {});
  }

  /** The first budget limit (with `raise` merged in) that the task's spending has already reached. */
  private exceededBudget(
    taskId: string,
    raise: TaskBudget = {},
  ): { metric: 'usd' | 'tokens' | 'duration'; current: number; limit: number } | undefined {
    const status = this.budgetTracker.getStatus(taskId);
    const checks = [
      ['usd', status.totalCostUsd, raise.maxUsd ?? status.budgetUsd],
      ['tokens', status.totalTokens, raise.maxTokens ?? status.budgetTokens],
      ['duration', status.elapsedSec, raise.maxDurationSec ?? status.maxDurationSec],
    ] as const;
    for (const [metric, current, limit] of checks) {
      if (limit !== undefined && limit > 0 && current >= limit) return { metric, current, limit };
    }
    return undefined;
  }

  /** Branches a continue into `to` builds on that no longer exist (none are needed to plan again). */
  private async missingBranches(task: TaskRecord, to: TaskState): Promise<string[]> {
    if (to === 'draft' || to === 'planning') return [];
    const needed = [
      task.integrationBranch,
      ...this.taskService.interruptedSubtasks(task.id).flatMap((s) => (s.branch ? [s.branch] : [])),
    ];
    const missing: string[] = [];
    for (const branch of needed) {
      if (!(await this.options.workspace.branchExists(branch))) missing.push(branch);
    }
    return missing;
  }

  /** Retry and reassign hand a subtask to an agent to implement: it must exist and have the `implementer` role. */
  private assertImplementer(agentId: string): void {
    if (this.registry.config(agentId)?.roles.includes('implementer')) return;
    throw new OrchestraError(
      ErrorCodes.InvalidParams,
      `agent ${agentId} cannot implement subtasks: it is unknown or lacks the implementer role`,
      { agentId, role: 'implementer' },
    );
  }

  async retrySubtask(subtaskId: string, agentId?: string): Promise<{ runId: string }> {
    const subtask = this.store.subtasks.get(subtaskId);
    if (!subtask) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    if (subtask.state !== 'blocked' && subtask.state !== 'failed') {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        `subtask ${subtaskId} is ${subtask.state}; only a blocked or failed subtask can be retried`,
      );
    }
    const { taskId } = subtask;
    const task = this.store.tasks.get(taskId);
    if (!task) throw new OrchestraError(ErrorCodes.NotFound, `task ${taskId} not found`);
    if (TERMINAL_TASK_STATES.includes(task.state)) {
      throw new OrchestraError(ErrorCodes.InvalidState, 'cannot modify subtask of finished task');
    }

    if (agentId) this.assertImplementer(agentId);

    const worktree = this.options.workspace.worktreePath(taskId, subtask.key);
    if (existsSync(worktree)) {
      const commit = subtask.headCommit ?? subtask.baseCommit ?? task.baseCommit;
      await this.options.workspace.cleanWorktreeToCommit(
        worktree,
        commit,
        `refs/orchestra/stash/retry-${subtaskId}-${Date.now()}`,
        subtask.branch,
      );
    }

    if (agentId) {
      await this.taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
    }

    this.excluded.delete(subtaskId);
    this.timeoutReassigned.delete(subtaskId);
    this.conflictRounds.delete(subtaskId);
    this.registry.expireHealth();

    await this.taskService.transitionSubtask(subtaskId, 'ready', 'user retry');
    this.track(
      this.registry
        .refreshHealth()
        .catch((e: unknown) => this.logger.warn('engine: health refresh failed', { error: String(e) }))
        .finally(() => this.tick(taskId)),
    );

    return { runId: newId() };
  }

  async reassignSubtask(subtaskId: string, agentId: string): Promise<void> {
    const subtask = this.store.subtasks.get(subtaskId);
    if (!subtask) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    const { taskId } = subtask;
    const task = this.store.tasks.get(taskId);
    if (!task) throw new OrchestraError(ErrorCodes.NotFound, `task ${taskId} not found`);
    if (TERMINAL_TASK_STATES.includes(task.state)) {
      throw new OrchestraError(ErrorCodes.InvalidState, 'cannot modify subtask of finished task');
    }

    if (
      subtask.state === 'in_progress' ||
      subtask.state === 'in_review' ||
      subtask.state === 'merged' ||
      subtask.state === 'skipped'
    ) {
      throw new OrchestraError(
        ErrorCodes.InvalidState,
        `cannot reassign subtask in state ${subtask.state}`,
      );
    }

    this.assertImplementer(agentId);

    if (subtask.state === 'blocked') {
      const worktree = this.options.workspace.worktreePath(taskId, subtask.key);
      if (existsSync(worktree) && task) {
        const commit = subtask.headCommit ?? subtask.baseCommit ?? task.baseCommit;
        await this.options.workspace.cleanWorktreeToCommit(
          worktree,
          commit,
          `refs/orchestra/stash/reassign-${subtaskId}-${Date.now()}`,
          subtask.branch,
        );
      }
      this.excluded.delete(subtaskId);
      this.timeoutReassigned.delete(subtaskId);
      this.conflictRounds.delete(subtaskId);
      this.registry.expireHealth();

      await this.taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
      await this.taskService.transitionSubtask(subtaskId, 'ready', `reassigned to ${agentId}`);
      this.track(
        this.registry
          .refreshHealth()
          .catch((e: unknown) => this.logger.warn('engine: health refresh failed', { error: String(e) }))
          .finally(() => this.tick(taskId)),
      );
    } else {
      await this.taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
    }
  }

  async skipSubtask(subtaskId: string, reason: string): Promise<void> {
    const subtask = this.store.subtasks.get(subtaskId);
    if (!subtask) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    const task = this.store.tasks.get(subtask.taskId);
    if (!task || TERMINAL_TASK_STATES.includes(task.state)) {
      throw new OrchestraError(ErrorCodes.InvalidState, 'cannot skip subtask of finished task');
    }
    if (subtask.state === 'in_progress' || subtask.state === 'in_review' || subtask.state === 'merged') {
      throw new OrchestraError(ErrorCodes.InvalidState, `cannot skip subtask in state ${subtask.state}`);
    }
    await this.taskService.transitionSubtask(subtaskId, 'skipped', reason);
    if (task.state !== 'paused') {
      this.tick(task.id);
      this.integrate(task.id);
    }
  }

  async decideReview(input: {
    taskId: string;
    decision: ReviewDecision;
    feedback?: string;
    targetBranch?: string;
    client?: ClientRef;
  }): Promise<void> {
    const { taskId, decision, feedback, targetBranch, client } = input;
    const extraPayload = client ? { decidedBy: client } : undefined;
    return this.decideMutex.run(taskId, async () => {
      const task = this.store.tasks.get(taskId);
      if (!task) throw new OrchestraError(ErrorCodes.NotFound, `task ${taskId} not found`);
      if (task.state !== 'awaiting_user_review') {
        throw new OrchestraError(
          ErrorCodes.InvalidState,
          `task ${taskId} is ${task.state}, not awaiting_user_review`,
        );
      }

      switch (decision) {
        case 'keep_branch': {
          await this.taskService.transitionTask(taskId, 'completed', 'review approved (keep_branch)', extraPayload);
          break;
        }
        case 'merge': {
          const snapshot = await this.options.workspace.statusSnapshot();
          if (snapshot.status !== '') {
            throw new OrchestraError(
              ErrorCodes.InvalidState,
              'Main repository working tree is dirty; commit or stash changes before merging',
            );
          }
          const target = targetBranch ?? (await this.options.workspace.currentBranch());
          try {
            await this.options.workspace.mergeIntegrationBranch(
              task.integrationBranch,
              target,
              `[orchestra] merge task ${task.id}: ${task.title}`,
            );
          } catch (mergeErr) {
            await this.options.workspace.abortMerge();
            throw mergeErr;
          }
          await this.taskService.transitionTask(taskId, 'completed', `merged into ${target}`, extraPayload);
          break;
        }
        case 'reject': {
          await this.taskService.transitionTask(taskId, 'cancelled', 'review rejected', extraPayload);
          break;
        }
        case 'request_changes': {
          await this.taskService.transitionTask(
            taskId,
            'running',
            `changes requested${feedback ? `: ${feedback}` : ''}`,
            { feedback, ...extraPayload },
          );
          this.track(
            this.planner
              .amend(taskId, feedback ?? '')
              .then(() => {
                const current = this.taskService.getTask(taskId);
                const allDone = current.subtasks.every(
                  (s) => s.state === 'merged' || s.state === 'skipped',
                );
                if (allDone) {
                  this.integrate(taskId);
                }
              })
              .catch(async (error: unknown) => {
                this.logger.error('engine: plan amendment failed', { taskId, error: String(error) });
                await this.failTask(taskId, `plan_amend_failed: ${messageOf(error)}`);
              })
              .finally(() => this.tick(taskId)),
          );
          break;
        }
      }
    });
  }

  /**
   * After a pause: a new main-repo baseline (the user may have committed meanwhile), then review and merge
   * what finished during the pause, then schedule again.
   */
  private resume(taskId: string, why = 'resumed'): void {
    const baseline = this.retakeSnapshot(taskId, why).catch(() => undefined);
    const engaged = this.engaged.get(taskId);
    for (const subtask of this.taskService.getTask(taskId).subtasks) {
      if (engaged?.has(subtask.id)) {
        // Its flow may already have seen the pause and be on its way out without acting: see `endFlow`.
        this.resumeWhenFree.add(subtask.id);
        continue;
      }
      if (RESUMABLE_SUBTASK_STATES.includes(subtask.state)) this.takeUp(taskId, subtask.id, baseline);
    }
    this.tick(taskId);
    // Paused during an integrate_fix run, or with every subtask already merged.
    this.integrate(taskId);
  }

  /** Review and merge (or a fix run for) a subtask whose next step a pause cut short. */
  private takeUp(taskId: string, subtaskId: string, before: Promise<unknown> = Promise.resolve()): void {
    this.engage(taskId, subtaskId);
    this.track(
      before
        .then(() => this.reviewAndMerge(taskId, subtaskId))
        .catch((error: unknown) => this.failStranded(taskId, subtaskId, error))
        .finally(() => this.endFlow(taskId, subtaskId)),
    );
  }

  /**
   * One flow of the subtask has ended. When a resume came while it was winding down and it was the last
   * flow, the subtask is taken up now if it still waits in a step the pause cut short; then the scheduler
   * ticks (a `ready` subtask, a freed slot).
   */
  private endFlow(taskId: string, subtaskId: string): void {
    this.disengage(taskId, subtaskId);
    if (!this.engaged.get(taskId)?.has(subtaskId) && this.resumeWhenFree.delete(subtaskId)) {
      const state = this.store.subtasks.get(subtaskId)?.state;
      const running = this.store.tasks.get(taskId)?.state === 'running';
      if (running && state !== undefined && RESUMABLE_SUBTASK_STATES.includes(state)) {
        this.takeUp(taskId, subtaskId);
      }
    }
    this.tick(taskId);
  }

  private cancelledByPause(runId: string): boolean {
    for (const runs of this.pauseCancelledRuns.values()) if (runs.has(runId)) return true;
    return false;
  }

  /** Hands the task to the integrator, which starts only once every subtask is merged or skipped. */
  integrate(taskId: string): void {
    if (!this.integrator.integrate) return;
    this.track(
      this.integrator
        .integrate(taskId)
        .catch((error: unknown) =>
          this.logger.error('engine: integration failed', { taskId, error: messageOf(error) }),
        ),
    );
  }

  private async afterFlow(
    taskId: string,
    subtaskId: string,
    agentId: string,
    end: FlowEnd,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const settle = (to: SubtaskState, reason: string) => this.settleSubtask(subtaskId, to, reason, payload);
    switch (end.kind) {
      case 'reported':
        if (TERMINAL_TASK_STATES.includes(this.taskService.getTask(taskId).task.state)) {
          await settle('cancelled', TASK_ENDED_REASON);
          return;
        }
        await this.taskService.transitionSubtask(subtaskId, 'in_review', 'implementation reported', {
          ...payload,
          runId: end.runId,
          agentId,
        });
        await this.reviewAndMerge(taskId, subtaskId);
        return;
      case 'reassign':
        await this.reassign(taskId, subtaskId, agentId, end.reason, payload);
        return;
      case 'unavailable':
        await this.replaceUnavailable(taskId, subtaskId, agentId, end.detail, payload);
        return;
      case 'failed':
        if (end.reason === 'model_unavailable') {
          await settle('blocked', 'model_unavailable');
          return;
        }
        await settle('failed', end.reason);
        return;
      case 'not_authenticated':
        await this.pauseForLogin(taskId, subtaskId, agentId, payload);
        return;
      case 'interrupted': {
        const state = this.taskService.getTask(taskId).task.state;
        // A paused task picks the subtask up again from its last commit when it resumes.
        await settle(TERMINAL_TASK_STATES.includes(state) ? 'cancelled' : 'ready', interruptedReason(state));
        return;
      }
      case 'main_repo_modified':
        await this.failMainRepoModified(taskId);
        await settle('failed', MAIN_REPO_MODIFIED);
        return;
      case 'unresolved_conflicts':
        // The bound of conflict fixes: the user decides how the conflict is resolved.
        await this.settleSubtask(subtaskId, 'blocked', MERGE_CONFLICT_REASON, {
          ...payload,
          conflicts: end.files,
          unresolved: true,
        });
        return;
    }
  }

  /**
   * Review, then merge when approved or a fix run when changes were requested (that run ends in a new
   * review through `afterFlow`). The review engine acquires and releases its reviewer's registry slot
   * itself and calls `guardMainRepo` after its runs.
   */
  private async reviewAndMerge(taskId: string, subtaskId: string): Promise<void> {
    const running = () => this.taskService.getTask(taskId).task.state === 'running';
    const state = () => this.store.subtasks.get(subtaskId)?.state;
    if (running() && state() === 'in_review') await this.reviewEngine.review(subtaskId);
    if (running() && state() === 'changes_requested') {
      await this.startFix(taskId, subtaskId, 'changes_requested');
    } else if (running() && state() === 'approved') {
      const merge = await this.integrator.mergeSubtask(subtaskId);
      if (merge.kind === 'conflict' && running() && state() === 'approved') {
        await this.resolveConflict(taskId, subtaskId, merge.conflicts);
      }
    }
  }

  /**
   * Spec section 13, merge conflict: a `fix` run for the subtask's implementer that resolves the conflicts of
   * merging the integration branch into the subtask's branch; the subtask is then reviewed again. After
   * `MAX_CONFLICT_FIXES` such runs it is blocked (`merge_conflict`) for the user.
   */
  private async resolveConflict(taskId: string, subtaskId: string, conflicts: string[]): Promise<void> {
    const rounds = this.conflictRounds.get(subtaskId) ?? 0;
    if (rounds >= MAX_CONFLICT_FIXES) {
      try {
        await this.taskService.transitionSubtask(
          subtaskId,
          'blocked',
          MERGE_CONFLICT_REASON,
          { conflicts, conflictFixes: rounds },
          'running',
        );
      } catch (error) {
        if (!isInvalidState(error)) throw error;
      }
      return;
    }
    this.conflictRounds.set(subtaskId, rounds + 1);
    await this.startFix(taskId, subtaskId, 'approved', { conflicts, round: rounds + 1 });
  }

  /**
   * Spec section 8, fix round: a `fix` run for the implementer that wrote the subtask, in its worktree, once
   * the agent has a free slot; the subtask waits in `from` meanwhile. When this resolves the fix flow is
   * running (or the subtask was settled, or waits for a resume because the task is paused); the flow
   * releases the slot itself.
   */
  private async startFix(
    taskId: string,
    subtaskId: string,
    from: 'changes_requested' | 'approved',
    conflictFix?: { conflicts: string[]; round: number },
  ): Promise<void> {
    const waiting = () => this.store.subtasks.get(subtaskId)?.state === from;
    const agentId = this.store.subtasks.get(subtaskId)?.assignedAgent;
    if (agentId === undefined) throw new Error('no implementer to fix the subtask');
    if (!(await this.acquireSlot(agentId, taskId, waiting))) {
      if (waiting() && this.taskService.getTask(taskId).task.state === 'running') {
        throw new Error(`implementer ${agentId} is not available for the fix`);
      }
      return;
    }
    try {
      await this.startSubtask(subtaskId, agentId, conflictFix ? { conflictFix } : {});
    } catch (error) {
      this.registry.release(agentId);
      // startSubtask already put the subtask back (`ready`) or failed it unless it never got that far.
      if (waiting() && this.taskService.getTask(taskId).task.state === 'running') throw error;
      this.logger.warn('engine: fix run not started', { taskId, subtaskId, error: messageOf(error) });
    }
  }

  private async acquireSlot(
    agentId: string,
    taskId: string,
    stillWanted: () => boolean = () => true,
  ): Promise<boolean> {
    for (;;) {
      if (this.taskService.getTask(taskId).task.state !== 'running' || !stillWanted()) return false;
      if (!this.registry.config(agentId)) return false;
      if (this.registry.acquire(agentId)) return true;
      await this.sleepWhileRunning(taskId, SLOT_POLL_MS);
    }
  }

  /** Spec section 13: hand the subtask to another implementer, or fail it when none is left. */
  private async reassign(
    taskId: string,
    subtaskId: string,
    agentId: string,
    reason: 'timed_out' | 'rate_limited' | 'model_unavailable',
    payload: Record<string, unknown>,
  ): Promise<void> {
    // A timeout is retried once with another agent; a second one fails the subtask.
    if (reason === 'timed_out' && this.timeoutReassigned.has(subtaskId)) {
      await this.settleSubtask(subtaskId, 'failed', reason, payload);
      return;
    }
    this.exclude(subtaskId, agentId);
    if (this.scheduler.implementerAvailability(taskId, subtaskId) === 'block') {
      await this.settleSubtask(subtaskId, 'failed', reason, payload);
      return;
    }
    if (reason === 'timed_out') this.timeoutReassigned.add(subtaskId);
    await this.settleSubtask(subtaskId, 'ready', `${reason} on ${agentId}; reassigning`, payload);
  }

  /**
   * Spec section 13, agent not installed or not startable: it is marked not ready (so no subtask is given
   * to it until its health is probed again) and the subtask goes to another implementer, or waits as
   * `blocked` (`no_agent`) for the user when none is left.
   */
  private async replaceUnavailable(
    taskId: string,
    subtaskId: string,
    agentId: string,
    detail: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    this.registry.markUnavailable(agentId, detail);
    this.exclude(subtaskId, agentId);
    if (this.scheduler.implementerAvailability(taskId, subtaskId) === 'block') {
      await this.settleSubtask(subtaskId, 'blocked', NO_AGENT_REASON, { ...payload, agentId, detail });
      return;
    }
    await this.settleSubtask(subtaskId, 'ready', `${agentId} unavailable (${detail}); reassigning`, payload);
  }

  /** Spec section 13: pause the task with the login hint; the subtask runs again after the resume. */
  private async pauseForLogin(
    taskId: string,
    subtaskId: string,
    agentId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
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
    await this.settleSubtask(subtaskId, 'ready', `waiting for ${agentId} to be signed in`, payload);
  }

  /**
   * Fails the task with `main_repo_modified`, listing the changed files while the baseline is still held.
   * Only a baseline already held counts (`snapshotOf` would take a fresh one, e.g. for a task another flow
   * failed meanwhile); without one, or when listing fails, the payload has no `changedFiles` (unknown).
   */
  private async failMainRepoModified(taskId: string): Promise<void> {
    const baseline = this.snapshots.get(taskId);
    let changedFiles: string[] | undefined;
    if (baseline) {
      try {
        changedFiles = (await this.options.workspace.changedSince(await baseline)).slice(0, MAX_CHANGED_FILES);
      } catch (error) {
        this.logger.warn('engine: could not list the changed files', { taskId, error: messageOf(error) });
      }
    }
    await this.failTask(taskId, MAIN_REPO_MODIFIED, changedFiles ? { changedFiles } : undefined);
  }

  private async failTask(taskId: string, reason: string, payload?: Record<string, unknown>): Promise<void> {
    try {
      await this.taskService.transitionTask(taskId, 'failed', reason, payload);
    } catch (error) {
      if (!isInvalidState(error)) throw error;
    }
  }

  /** Moves an `in_progress` subtask on; a subtask someone else already moved is left alone. */
  private async settleSubtask(
    subtaskId: string,
    to: SubtaskState,
    reason: string,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    if (this.store.subtasks.get(subtaskId)?.state !== 'in_progress') return;
    try {
      await this.taskService.transitionSubtask(subtaskId, to, reason, payload);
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

  private async cancelActiveRuns(taskId: string, options: { forPause?: boolean } = {}): Promise<void> {
    const active = this.store.runs.listByTask(taskId).filter((r) => ACTIVE_RUN_STATES.includes(r.state));
    if (options.forPause && active.length > 0) {
      let runs = this.pauseCancelledRuns.get(taskId);
      if (!runs) this.pauseCancelledRuns.set(taskId, (runs = new Set()));
      for (const r of active) runs.add(r.id);
    }
    await Promise.all(
      active.map(async (r) => {
        if (this.runManager.isActive(r.id)) {
          await this.runManager.cancel(r.id);
        } else {
          this.store.runs.update(r.id, { state: 'cancelled' });
        }
      }),
    );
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

  /** A new main-repo baseline for the task; later guards compare against it. */
  private retakeSnapshot(taskId: string, why: string): Promise<StatusSnapshot> {
    this.snapshots.delete(taskId);
    this.logger.info('engine: main-repo baseline taken', { taskId, why });
    const snapshot = this.snapshotOf(taskId);
    this.track(snapshot);
    return snapshot;
  }

  private async mainRepoUnchanged(taskId: string): Promise<boolean> {
    return this.options.workspace.mainRepoUnchanged(await this.snapshotOf(taskId));
  }

  /** Waits for a rate limit to pass, but no longer than the task stays `running`. */
  private sleepWhileRunning(taskId: string, ms: number): Promise<void> {
    const signal = this.signalWhile(taskId, 'running');
    if (signal.aborted) return Promise.resolve();
    return (this.options.sleep ?? abortableSleep)(ms, signal);
  }

  private signalWhile(taskId: string, state: TaskState): AbortSignal {
    if (this.taskService.getTask(taskId).task.state !== state) return AbortSignal.abort();
    const key = `${taskId}|${state}`;
    let stop = this.stopSignals.get(key);
    if (!stop) this.stopSignals.set(key, (stop = new AbortController()));
    return stop.signal;
  }

  private exclude(subtaskId: string, agentId: string): void {
    let excluded = this.excluded.get(subtaskId);
    if (!excluded) this.excluded.set(subtaskId, (excluded = new Set()));
    excluded.add(agentId);
  }

  private tick(taskId: string): void {
    this.track(
      (async () => {
        if (!(await this.budgetTracker.checkWallClock(taskId))) return;
        await this.scheduler.tick(taskId);
      })().catch((error: unknown) =>
        this.logger.error('engine: scheduler tick failed', { taskId, error: String(error) }),
      ),
    );
  }

  private tickRunningTasks(): void {
    for (const task of this.store.tasks.list({ state: 'running' })) this.tick(task.id);
  }

  private engage(taskId: string, subtaskId: string): void {
    let flows = this.engaged.get(taskId);
    if (!flows) this.engaged.set(taskId, (flows = new Map()));
    flows.set(subtaskId, (flows.get(subtaskId) ?? 0) + 1);
  }

  /** Ends one flow's engagement; another flow of the same subtask keeps its own. */
  private disengage(taskId: string, subtaskId: string): void {
    const flows = this.engaged.get(taskId);
    const count = flows?.get(subtaskId) ?? 0;
    if (count > 1) flows?.set(subtaskId, count - 1);
    else flows?.delete(subtaskId);
    if (flows?.size === 0) this.engaged.delete(taskId);
  }

  private forgetSubtasks(taskId: string): void {
    for (const subtask of this.store.subtasks.listByTask(taskId)) {
      this.excluded.delete(subtask.id);
      this.timeoutReassigned.delete(subtask.id);
      this.conflictRounds.delete(subtask.id);
      this.resumeWhenFree.delete(subtask.id);
    }
  }

  private track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    const forget = () => void this.pending.delete(promise);
    promise.then(forget, forget);
  }
}
