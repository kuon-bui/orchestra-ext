import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type {
  Complexity,
  ConfigV1,
  ModelPins,
  ModelSource,
  RunState,
  SubtaskRecord,
  TaskDetail,
} from '@orchestra/protocol';
import type { AgentRegistry } from '../agents/registry.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { systemClock } from '../util/clock.ts';
import type { Logger } from '../util/log.ts';
import { createKeyedMutex } from '../util/mutex.ts';
import { ModelSelector } from './model-selector.ts';
import type { TaskService } from './task-service.ts';

/** Runs that occupy a slot of the task's `maxParallelRuns`. */
const ACTIVE_RUN_STATES: readonly RunState[] = ['queued', 'starting', 'running'];

const DEFAULT_MAX_PARALLEL_RUNS = DEFAULT_CONFIG.orchestration?.maxParallelRuns ?? 1;

/** Re-probing after a config change is bounded so a reload storm cannot spin one tick forever. */
const MAX_HEALTH_ROUNDS = 3;

export const NO_AGENT_REASON = 'no_agent';

import { providerOf } from '../agents/model-catalog.ts';
export { providerOf };

export type ReviewerChoice = {
  agentId: string;
  model: string | null;
  source: ModelSource;
};

export type SchedulerRegistry = Pick<
  AgentRegistry,
  | 'config'
  | 'ids'
  | 'models'
  | 'ensureHealth'
  | 'needsProbe'
  | 'healthState'
  | 'isHealthy'
  | 'activeRuns'
  | 'acquire'
  | 'release'
>;

/**
 * Starts the run of `subtaskId` on `agentId` (Task 16). Contract, which the scheduler's exactly-once
 * guarantee rests on: before the promise resolves the subtask has left `ready` (moved to `in_progress`)
 * and the run row exists (`queued`/`starting`), so the next tick sees both. It must also re-check that the
 * task is still `running` (a pause can land between the scheduler's check and this call) and throw if it is
 * not. If it throws, the scheduler releases the slot it acquired and leaves the subtask for a later tick.
 *
 * The scheduler calls `registry.acquire(agentId)` before calling this; whoever ends the run (Task 16's
 * run-completion path) must call `registry.release(agentId)` exactly once per successful call.
 */
export type StartSubtask = (subtaskId: string, agentId: string) => Promise<void>;

export type SchedulerOptions = {
  taskService: Pick<TaskService, 'getTask' | 'transitionSubtask'>;
  registry: SchedulerRegistry;
  /** A getter picks up config reloads. */
  config: ConfigV1 | (() => ConfigV1);
  startSubtask: StartSubtask;
  selector?: ModelSelector;
  taskModels?: (taskId: string) => ModelPins | undefined;
  /** Agents never to pick for a subtask (one that timed out or stayed rate limited on it). */
  excludedAgents?: (subtaskId: string) => readonly string[];
  /**
   * Subtasks of the task that the run-completion path is still working on between two of their runs (a
   * retry, a correction, a rate-limit wait, the review that follows). Each one occupies a slot of
   * `maxParallelRuns` like an active run, counted once together with its own runs.
   */
  engagedSubtasks?: (taskId: string) => Iterable<string>;
  logger?: Logger;
};

type Choice = { kind: 'start'; agentId: string } | { kind: 'wait' } | { kind: 'block' };

export type ImplementerAvailability = Choice['kind'];

/**
 * Decides which agent runs which `ready` subtask (spec sections 5 and 7). Pure policy plus the calls to
 * `startSubtask`; it never runs agents itself.
 *
 * `tick` is serialised per task (queued ticks run one after another) and idempotent: it only starts a
 * subtask that is `ready` when it looks, and `startSubtask` moves it out of `ready` before resolving, so
 * a second tick after (or queued behind) the first finds nothing to start twice.
 */
export class Scheduler {
  private readonly options: SchedulerOptions;
  private readonly selector: ModelSelector;
  private readonly mutex = createKeyedMutex();

  constructor(options: SchedulerOptions) {
    this.options = options;
    this.selector =
      options.selector ?? new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
  }

  /** Starts as many `ready` subtasks of a running task as the limits allow; blocks those no agent can take. */
  tick(taskId: string): Promise<void> {
    return this.mutex.run(taskId, () => this.runTick(taskId));
  }

  /**
   * The reviewer for a subtask implemented by `implementer`: the first healthy `roles.reviewers` agent
   * with the reviewer role, never the implementer pair when `requireDifferentReviewer` (default true), and
   * preferring one of another provider. `options.exclude` contains whole agent IDs (string) or specific
   * `(agentId, model)` pairs already tried; a `null` model counts as the agent's configured `model` when
   * compared with tried pairs. `options.agentId` limits the pick to that agent. Undefined when there is
   * none. Reads cached health only.
   */
  pickReviewer(
    subtask: Pick<SubtaskRecord, 'id'> & Partial<Pick<SubtaskRecord, 'taskId'>>,
    implementer: { agentId: string; model: string | null } | string,
    options: {
      exclude?: readonly ({ agentId: string; model: string | null } | string)[];
      /** Only this agent's models are considered (a model switch stays with the agent). */
      agentId?: string;
    } = {},
  ): ReviewerChoice | undefined {
    const { registry } = this.options;
    const selector = this.selector;
    const config = this.config();
    const requireDifferent = config.orchestration?.requireDifferentReviewer ?? true;

    const implPair =
      typeof implementer === 'string' ? { agentId: implementer, model: null } : implementer;

    const wholeAgents = new Set<string>();
    const pairs: { agentId: string; model: string | null }[] = [];
    if (options.exclude) {
      for (const e of options.exclude) {
        if (typeof e === 'string') wholeAgents.add(e);
        else pairs.push(e);
      }
    }

    const taskPins = subtask.taskId ? this.options.taskModels?.(subtask.taskId) : undefined;
    const pinnedReviewAgent = taskPins?.review?.agent;

    const baseCandidates =
      pinnedReviewAgent !== undefined
        ? (registry.config(pinnedReviewAgent)?.roles.includes('reviewer') ? [pinnedReviewAgent] : [])
        : this.candidates(config.roles?.reviewers, 'reviewer');

    const candidates = baseCandidates.filter(
      (id) =>
        registry.isHealthy(id) &&
        !wholeAgents.has(id) &&
        (options.agentId === undefined || id === options.agentId),
    );

    let subtaskInfo: { complexity?: Complexity; reviewRound: number } | undefined;
    if (subtask.taskId) {
      try {
        const taskDetail = this.options.taskService.getTask(subtask.taskId);
        const subtaskRecord = taskDetail?.subtasks.find((s) => s.id === subtask.id);
        const plan = taskDetail?.plans.find((p) => p.id === subtaskRecord?.planId);
        const planSubtask = plan?.body.subtasks.find((s) => s.key === subtaskRecord?.key);
        subtaskInfo = {
          complexity: planSubtask?.complexity,
          reviewRound: subtaskRecord?.reviewRound ?? 0,
        };
      } catch {
        // Task not found in store (e.g. unit tests without seeded task)
      }
    }

    const implProvider = providerOf(
      implPair.agentId,
      implPair.model,
      registry.config(implPair.agentId),
    );

    const choices: ReviewerChoice[] = [];

    for (const agentId of candidates) {
      const cfg = registry.config(agentId);
      if (!cfg) continue;

      const agentExcludedModels = pairs
        .filter((e) => e.agentId === agentId && e.model !== null)
        .map((e) => e.model as string);

      const sel = selector.select({
        kind: 'review',
        agentId,
        agent: cfg,
        available: registry.models(agentId),
        pins: taskPins,
        subtask: subtaskInfo,
        avoidProvider: implProvider,
        avoidPair: requireDifferent ? implPair : undefined,
        exclude: agentExcludedModels,
      });

      if (!sel.ok) continue;

      const norm = (m: string | null) => m ?? cfg.model ?? null;
      if (pairs.some((e) => e.agentId === agentId && norm(e.model) === norm(sel.model))) {
        continue;
      }
      if (sel.model === null && !cfg.model && pairs.some((e) => e.agentId === agentId)) {
        continue;
      }

      choices.push({
        agentId,
        model: sel.model,
        source: sel.source,
      });
    }

    if (choices.length === 0) return undefined;

    const diffProvider = choices.find((c) => {
      const prov = providerOf(c.agentId, c.model, registry.config(c.agentId));
      return prov !== implProvider;
    });

    return diffProvider ?? choices[0];
  }

  /**
   * An implementer for a run that belongs to no subtask (`integrate_fix`): the healthy `roles.implementers`
   * agent with the fewest active runs, ties in configured order (one with a free slot first). Undefined when
   * none is healthy. Reads cached health only.
   */
  pickImplementer(
    options: { exclude?: readonly string[]; agentId?: string } = {},
  ): string | undefined {
    const { registry } = this.options;
    if (options.agentId !== undefined) {
      if (!registry.isHealthy(options.agentId) || options.exclude?.includes(options.agentId)) {
        return undefined;
      }
      return options.agentId;
    }
    const healthy = this.candidates(this.config().roles?.implementers, 'implementer').filter(
      (id) => registry.isHealthy(id) && !options.exclude?.includes(id),
    );
    const free = (id: string) => registry.activeRuns(id) < (registry.config(id)?.maxConcurrent ?? 0);
    const byLoad = (a: string, b: string) => registry.activeRuns(a) - registry.activeRuns(b);
    return healthy.filter(free).sort(byLoad).at(0) ?? healthy.at(0);
  }

  /**
   * Whether an implementer the subtask may use (its excluded agents left out) could take it now (`start`),
   * later (`wait`: busy, or health unknown) or never (`block`: nobody healthy). Reads cached health only.
   */
  implementerAvailability(taskId: string, subtaskId: string): ImplementerAvailability {
    const detail = this.options.taskService.getTask(taskId);
    const subtask = detail.subtasks.find((s) => s.id === subtaskId);
    if (!subtask) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    return this.choose(detail, subtask).kind;
  }

  private config(): ConfigV1 {
    const { config } = this.options;
    return typeof config === 'function' ? config() : config;
  }

  /** Configured order, or every agent with the role when the config lists none. Unknown ids are dropped. */
  private candidates(listed: string[] | undefined, role: 'implementer' | 'reviewer'): string[] {
    const { registry } = this.options;
    const ids = listed ?? registry.ids();
    return [...new Set(ids)].filter((id) => registry.config(id)?.roles.includes(role));
  }

  private async runTick(taskId: string): Promise<void> {
    const { taskService, registry, startSubtask } = this.options;
    // Subtasks this tick already handed to startSubtask: never offered twice, whatever startSubtask did.
    const offered = new Set<string>();
    let healthRounds = 0;
    for (;;) {
      const detail = taskService.getTask(taskId);
      if (detail.task.state !== 'running') return;
      const maxParallel = this.config().orchestration?.maxParallelRuns ?? DEFAULT_MAX_PARALLEL_RUNS;
      if (this.occupiedSlots(detail) >= maxParallel) return;
      const ready = this.readyInPlanOrder(detail).filter((s) => !offered.has(s.id));
      if (ready.length === 0) return;

      // Agents never probed, or whose launch settings changed (config reload) while this tick was busy,
      // have unknown health. Probing covers only those; a probe already running is shared. An on-demand agent
      // nothing wants (agy) stays unknown on purpose and a probe would skip it, so it does not count.
      if (healthRounds < MAX_HEALTH_ROUNDS && registry.needsProbe()) {
        healthRounds++;
        await registry.ensureHealth();
        continue;
      }

      let progressed = false;
      for (const subtask of ready) {
        const choice = this.choose(detail, subtask);
        if (choice.kind === 'wait') continue;
        progressed = true;
        if (choice.kind === 'block') {
          try {
            // Checked inside the TaskService lock: a pause queued ahead of us must not get a blocked subtask.
            await taskService.transitionSubtask(subtask.id, 'blocked', NO_AGENT_REASON, undefined, 'running');
          } catch (error) {
            if (error instanceof OrchestraError && error.code === ErrorCodes.InvalidState) return;
            throw error;
          }
          break;
        }
        // Reserved before the call so a failure or a concurrent starter cannot overbook the agent.
        if (!registry.acquire(choice.agentId)) continue;
        offered.add(subtask.id);
        try {
          await startSubtask(subtask.id, choice.agentId);
        } catch (error) {
          registry.release(choice.agentId);
          this.options.logger?.warn('scheduler: startSubtask failed', {
            taskId,
            subtaskId: subtask.id,
            agentId: choice.agentId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }
      if (!progressed) return;
    }
  }

  /** Active runs of the task plus engaged subtasks; a subtask with an active run counts once. */
  private occupiedSlots(detail: TaskDetail): number {
    const slots = new Set<string>();
    for (const run of detail.runs) {
      if (ACTIVE_RUN_STATES.includes(run.state)) slots.add(run.subtaskId ?? `run:${run.id}`);
    }
    for (const id of this.options.engagedSubtasks?.(detail.task.id) ?? []) slots.add(id);
    return slots.size;
  }

  /** `ready` subtasks in the order of the plan they came from (store order is not plan order). */
  private readyInPlanOrder(detail: TaskDetail): SubtaskRecord[] {
    const order = new Map<string, number>();
    for (const plan of detail.plans)
      plan.body.subtasks.forEach((s, i) => order.set(`${plan.id}:${s.key}`, i));
    const position = (s: SubtaskRecord) => order.get(`${s.planId}:${s.key}`) ?? Number.MAX_SAFE_INTEGER;
    return detail.subtasks.filter((s) => s.state === 'ready').sort((a, b) => position(a) - position(b));
  }

  private choose(detail: TaskDetail, subtask: SubtaskRecord): Choice {
    const { registry } = this.options;
    const config = this.config();
    const plan = detail.plans.find((p) => p.id === subtask.planId);
    const planSubtask = plan?.body.subtasks.find((s) => s.key === subtask.key);
    const preferred = planSubtask?.preferredAgent;
    const preferredModel = planSubtask?.preferredModel;

    const state = (id: string) => registry.healthState(id);
    const free = (id: string) => registry.activeRuns(id) < (registry.config(id)?.maxConcurrent ?? 0);
    const excluded = new Set(this.options.excludedAgents?.(subtask.id) ?? []);
    const allowed = (id: string) => !excluded.has(id);

    const pinnedAgent = this.options.taskModels?.(detail.task.id)?.implement?.agent;
    if (pinnedAgent !== undefined) {
      if (!allowed(pinnedAgent)) return { kind: 'block' };
      const health = state(pinnedAgent);
      if (health === 'unknown') return { kind: 'wait' };
      if (health !== 'healthy') return { kind: 'block' };
      return free(pinnedAgent) ? { kind: 'start', agentId: pinnedAgent } : { kind: 'wait' };
    }

    const listed = this.candidates(config.roles?.implementers, 'implementer').filter(allowed);
    const preferredCandidates =
      preferred === undefined ? [] : this.candidates([preferred], 'implementer').filter(allowed);
    const pool = listed.filter((id) => state(id) === 'healthy');

    if (
      preferred !== undefined &&
      preferredCandidates.some((id) => state(id) === 'healthy') &&
      free(preferred)
    ) {
      return { kind: 'start', agentId: preferred };
    }

    if (preferred === undefined && preferredModel !== undefined) {
      const modelAgent = pool
        .filter(free)
        .find((id) => {
          const cfg = registry.config(id);
          return cfg?.modelTiers !== undefined && preferredModel in cfg.modelTiers;
        });
      if (modelAgent !== undefined) {
        return { kind: 'start', agentId: modelAgent };
      }
    }
    const anyHealthy = pool.length > 0 || preferredCandidates.some((id) => state(id) === 'healthy');
    // Spec 13 blocks only when no healthy agent is left; an agent whose health is unknown may still be one.
    const anyUnknown = [...listed, ...preferredCandidates].some((id) => state(id) === 'unknown');
    if (pool.length === 0) return anyHealthy || anyUnknown ? { kind: 'wait' } : { kind: 'block' };

    // Least active runs first; ties keep the configured order (sort is stable).
    const best = pool
      .filter(free)
      .sort((a, b) => registry.activeRuns(a) - registry.activeRuns(b))
      .at(0);
    return best === undefined ? { kind: 'wait' } : { kind: 'start', agentId: best };
  }
}
