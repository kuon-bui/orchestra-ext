import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { ConfigV1, RunState, SubtaskRecord, TaskDetail } from '@orchestra/protocol';
import type { AgentRegistry } from '../agents/registry.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import type { Logger } from '../util/log.ts';
import { createKeyedMutex } from '../util/mutex.ts';
import type { TaskService } from './task-service.ts';

/** Runs that occupy a slot of the task's `maxParallelRuns`. */
const ACTIVE_RUN_STATES: readonly RunState[] = ['queued', 'starting', 'running'];

const DEFAULT_MAX_PARALLEL_RUNS = DEFAULT_CONFIG.orchestration?.maxParallelRuns ?? 1;

/** Re-probing after a config change is bounded so a reload storm cannot spin one tick forever. */
const MAX_HEALTH_ROUNDS = 3;

export const NO_AGENT_REASON = 'no_agent';

const PROVIDERS: Record<string, string> = { claude: 'anthropic', codex: 'openai', agy: 'google' };

/** Which vendor backs an agent: the built-in ids map to their vendor, a custom agent is its own provider. */
export const providerOf = (agentId: string): string => PROVIDERS[agentId] ?? agentId;

export type SchedulerRegistry = Pick<
  AgentRegistry,
  'config' | 'ids' | 'ensureHealth' | 'healthState' | 'isHealthy' | 'activeRuns' | 'acquire' | 'release'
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
  logger?: Logger;
};

type Choice = { kind: 'start'; agentId: string } | { kind: 'wait' } | { kind: 'block' };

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
  private readonly mutex = createKeyedMutex();

  constructor(options: SchedulerOptions) {
    this.options = options;
  }

  /** Starts as many `ready` subtasks of a running task as the limits allow; blocks those no agent can take. */
  tick(taskId: string): Promise<void> {
    return this.mutex.run(taskId, () => this.runTick(taskId));
  }

  /**
   * The reviewer for a subtask implemented by `implementerId`: the first healthy `roles.reviewers` agent
   * with the reviewer role, never the implementer when `requireDifferentReviewer` (default true), and
   * preferring one of another provider. Undefined when there is none. Reads cached health only.
   */
  pickReviewer(_subtask: Pick<SubtaskRecord, 'id'>, implementerId: string): string | undefined {
    const { registry } = this.options;
    const config = this.config();
    const requireDifferent = config.orchestration?.requireDifferentReviewer ?? true;
    const candidates = this.candidates(config.roles?.reviewers, 'reviewer').filter(
      (id) => registry.isHealthy(id) && !(requireDifferent && id === implementerId),
    );
    const provider = providerOf(implementerId);
    return candidates.find((id) => providerOf(id) !== provider) ?? candidates[0];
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
      const running = detail.runs.filter((r) => ACTIVE_RUN_STATES.includes(r.state)).length;
      if (running >= maxParallel) return;
      const ready = this.readyInPlanOrder(detail).filter((s) => !offered.has(s.id));
      if (ready.length === 0) return;

      // Agents never probed, or whose launch settings changed (config reload) while this tick was busy,
      // have unknown health. Probing covers only those; a probe already running is shared.
      if (
        healthRounds < MAX_HEALTH_ROUNDS &&
        registry.ids().some((id) => registry.healthState(id) === 'unknown')
      ) {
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
    const preferred = plan?.body.subtasks.find((s) => s.key === subtask.key)?.preferredAgent;

    const state = (id: string) => registry.healthState(id);
    const free = (id: string) => registry.activeRuns(id) < (registry.config(id)?.maxConcurrent ?? 0);
    const listed = this.candidates(config.roles?.implementers, 'implementer');
    const preferredCandidates = preferred === undefined ? [] : this.candidates([preferred], 'implementer');
    const pool = listed.filter((id) => state(id) === 'healthy');

    if (
      preferred !== undefined &&
      preferredCandidates.some((id) => state(id) === 'healthy') &&
      free(preferred)
    ) {
      return { kind: 'start', agentId: preferred };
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
