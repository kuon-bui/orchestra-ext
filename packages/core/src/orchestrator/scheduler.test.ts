import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRole, ConfigV1, CoreEvent, HealthStatus, PlanV1, SubtaskState } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { AgentRegistry } from '../agents/registry.ts';
import type { AgentConfig } from '../agents/registry.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { systemClock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { ModelSelector } from './model-selector.ts';
import { NO_AGENT_REASON, Scheduler, providerOf } from './scheduler.ts';
import type { SchedulerOptions, StartSubtask } from './scheduler.ts';
import { TaskService } from './task-service.ts';

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let service: TaskService;
let emitted: CoreEvent[];

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-sched-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  emitted = [];
  const bus = createEventBus();
  bus.on('*', (e) => emitted.push(e));
  service = new TaskService({ store, bus, clock: systemClock, workspace });
});

afterEach(() => {
  store.close();
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const agent = (id: string, roles: AgentRole[], maxConcurrent = 2): AgentConfig => ({
  id,
  transport: 'acp',
  command: 'never-spawned',
  roles,
  maxConcurrent,
});

const config = (over: Partial<NonNullable<ConfigV1['orchestration']>> = {}, roles: ConfigV1['roles'] = {}) =>
  ({
    ...DEFAULT_CONFIG,
    roles: { planner: 'claude', implementers: ['codex', 'claude'], reviewers: ['claude', 'codex'], ...roles },
    orchestration: { ...DEFAULT_CONFIG.orchestration, ...over },
  }) satisfies ConfigV1;

type World = {
  registry: AgentRegistry;
  scheduler: Scheduler;
  health: Map<string, boolean>;
  probes: string[];
  started: { subtaskId: string; agentId: string }[];
  startSubtask: StartSubtask;
};

/** Health comes from `health` (default: ready); real adapters are never probed. */
function world(
  opts: {
    agents?: AgentConfig[];
    cfg?: ConfigV1;
    start?: (subtaskId: string, agentId: string) => Promise<void>;
    excludedAgents?: SchedulerOptions['excludedAgents'];
    engagedSubtasks?: SchedulerOptions['engagedSubtasks'];
    taskModels?: SchedulerOptions['taskModels'];
    wanted?: (id: string) => boolean;
  } = {},
): World {
  const agents = opts.agents ?? [
    agent('claude', ['planner', 'implementer', 'reviewer']),
    agent('codex', ['implementer', 'reviewer']),
  ];
  const health = new Map<string, boolean>();
  const probes: string[] = [];
  const registry = new AgentRegistry(agents, {
    probe: async (c): Promise<HealthStatus> => {
      probes.push(c.id);
      const ready = health.get(c.id) ?? true;
      return { ready, installed: ready, authenticated: 'unknown' };
    },
    ...(opts.wanted ? { wanted: opts.wanted } : {}),
  });
  const started: World['started'] = [];
  const startSubtask: StartSubtask = async (subtaskId, agentId) => {
    await opts.start?.(subtaskId, agentId);
    await service.transitionSubtask(subtaskId, 'in_progress');
    const sub = store.subtasks.get(subtaskId)!;
    store.runs.insert({
      id: newId(),
      taskId: sub.taskId,
      subtaskId,
      kind: 'implement',
      agentId,
      state: 'running',
    });
    started.push({ subtaskId, agentId });
  };
  const scheduler = new Scheduler({
    taskService: service,
    registry,
    config: opts.cfg ?? config(),
    startSubtask,
    selector: new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
    excludedAgents: opts.excludedAgents,
    engagedSubtasks: opts.engagedSubtasks,
    taskModels: opts.taskModels,
  });
  return { registry, scheduler, health, probes, started, startSubtask };
}

const spec = (key: string, dependsOn: string[] = [], over: Record<string, unknown> = {}) => ({
  key,
  title: `Subtask ${key}`,
  description: `Do ${key}`,
  paths: [`src/${key}`],
  acceptance: ['it works'],
  dependsOn,
  ...over,
});

async function runningTask(plan: PlanV1) {
  const task = await service.createTask({ title: 't', description: 'd', mode: 'step' });
  await service.transitionTask(task.id, 'planning');
  await service.savePlan(task.id, plan, 'planner');
  await service.transitionTask(task.id, 'awaiting_plan_approval');
  await service.approvePlan(task.id, 1);
  const byKey = () => new Map(service.getTask(task.id).subtasks.map((s) => [s.key, s]));
  return {
    id: task.id,
    sub: (key: string) => byKey().get(key)!.id,
    state: (key: string): SubtaskState => byKey().get(key)!.state,
  };
}

const roots = (...keys: string[]): PlanV1 => ({ summary: 's', subtasks: keys.map((k) => spec(k)) });

/** Ends the run of a subtask as the run-completion path would: run finished, slot released. */
function finishRun(w: World, subtaskId: string): void {
  const run = store.runs
    .listByTask(store.subtasks.get(subtaskId)!.taskId)
    .find((r) => r.subtaskId === subtaskId)!;
  store.runs.update(run.id, { state: 'succeeded' });
  w.registry.release(run.agentId);
}

const startedKeys = (w: World) => w.started.map((s) => store.subtasks.get(s.subtaskId)!.key);

describe('ordering', () => {
  it('starts roots in plan order and a dependent only after its dependencies are merged', async () => {
    const w = world();
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S3', ['S1', 'S2']), spec('S2'), spec('S1')],
    });
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S2', 'S1']);
    expect(task.state('S3')).toBe('pending');

    for (const key of ['S1', 'S2']) {
      finishRun(w, task.sub(key));
      for (const to of ['in_review', 'approved', 'merged'] as const)
        await service.transitionSubtask(task.sub(key), to);
    }
    await service.markDependentsReady(task.id);
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S2', 'S1', 'S3']);
  });

  it('does nothing when no subtask is ready', async () => {
    const w = world();
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    await w.scheduler.tick(task.id);
    expect(w.started).toHaveLength(1);
  });
});

describe('concurrency limits', () => {
  it('never exceeds maxParallelRuns of the task, counted from stored runs', async () => {
    const w = world({ cfg: config({ maxParallelRuns: 2 }) });
    const task = await runningTask(roots('S1', 'S2', 'S3', 'S4'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2']);

    finishRun(w, task.sub('S1'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2', 'S3']);
  });

  it('counts queued and starting runs, and ignores runs of other tasks', async () => {
    const w = world({ cfg: config({ maxParallelRuns: 2 }) });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    const other = await runningTask(roots('S9'));
    const insert = (taskId: string, state: 'queued' | 'starting' | 'running') =>
      store.runs.insert({ id: newId(), taskId, kind: 'implement', agentId: 'codex', state });
    insert(task.id, 'queued');
    insert(other.id, 'running');
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1']);
    insert(task.id, 'starting');
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1']);
  });

  it("respects each agent's maxConcurrent and waits, leaving the subtask ready", async () => {
    const w = world({
      agents: [agent('claude', ['implementer'], 1), agent('codex', ['implementer'], 1)],
      cfg: config({ maxParallelRuns: 5 }),
    });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    await w.scheduler.tick(task.id);
    expect(w.started.map((s) => s.agentId).sort()).toEqual(['claude', 'codex']);
    expect(task.state('S3')).toBe('ready');

    finishRun(w, task.sub('S1'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2', 'S3']);
    expect(w.registry.activeRuns(w.started[0]!.agentId)).toBe(1);
  });
});

describe('implementer selection', () => {
  it('takes the least loaded healthy agent, ties by roles.implementers order', async () => {
    const w = world({ cfg: config({ maxParallelRuns: 9 }) });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    w.registry.acquire('codex');
    w.registry.acquire('codex');
    // codex is full (2 of 2), so both go to claude.
    await w.scheduler.tick(task.id);
    expect(w.started.map((s) => s.agentId)).toEqual(['claude', 'claude']);

    w.registry.release('codex');
    w.registry.release('codex');
    const w2 = world({ cfg: config({ maxParallelRuns: 9 }) });
    const task2 = await runningTask(roots('S1', 'S2', 'S3', 'S4'));
    await w2.scheduler.tick(task2.id);
    expect(w2.started.map((s) => s.agentId)).toEqual(['codex', 'claude', 'codex', 'claude']);
  });

  it('honours a healthy preferredAgent with the implementer role', async () => {
    const w = world();
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S1', [], { preferredAgent: 'claude' })],
    });
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([{ subtaskId: task.sub('S1'), agentId: 'claude' }]);
  });

  it('choose prefers an agent listing preferredModel when preferredAgent is unset', async () => {
    const router = {
      ...agent('9router', ['implementer']),
      modelTiers: { 'ds/fast': { tier: 'fast' as const, provider: 'deepseek' } },
    };
    const w = world({
      agents: [agent('claude', ['implementer']), router],
      cfg: config({ maxParallelRuns: 1 }, { implementers: ['claude', '9router'] }),
    });
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S1', [], { preferredModel: 'ds/fast' })],
    });
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([{ subtaskId: task.sub('S1'), agentId: '9router' }]);
  });

  it('preferredAgent wins over preferredModel when both are set', async () => {
    const router = {
      ...agent('9router', ['implementer']),
      modelTiers: { 'ds/fast': { tier: 'fast' as const, provider: 'deepseek' } },
    };
    const w = world({
      agents: [agent('claude', ['implementer']), router],
      cfg: config({ maxParallelRuns: 1 }, { implementers: ['claude', '9router'] }),
    });
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S1', [], { preferredAgent: 'claude', preferredModel: 'ds/fast' })],
    });
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([{ subtaskId: task.sub('S1'), agentId: 'claude' }]);
  });

  it('ignores a preferredAgent that is unhealthy, lacks the role, is unknown or is full', async () => {
    const agents = [
      agent('claude', ['implementer'], 1),
      agent('codex', ['implementer']),
      agent('rev', ['reviewer']),
    ];
    const cases: [string, (w: World) => void][] = [
      ['unhealthy', (w) => w.health.set('claude', false)],
      ['not an implementer', () => {}],
      ['unknown', () => {}],
      ['full', (w) => void w.registry.acquire('claude')],
    ];
    for (const [name, setup] of cases) {
      const w = world({ agents });
      const preferredAgent = name === 'not an implementer' ? 'rev' : name === 'unknown' ? 'ghost' : 'claude';
      const task = await runningTask({ summary: 's', subtasks: [spec('S1', [], { preferredAgent })] });
      setup(w);
      await w.scheduler.tick(task.id);
      expect(
        w.started.map((s) => s.agentId),
        name,
      ).toEqual(['codex']);
    }
  });

  it('waits for a busy preferredAgent that is outside roles.implementers instead of blocking', async () => {
    const w = world({
      agents: [agent('solo', ['implementer'], 1)],
      cfg: config({}, { implementers: [] }),
    });
    const task = await runningTask({ summary: 's', subtasks: [spec('S1', [], { preferredAgent: 'solo' })] });
    w.registry.acquire('solo');
    await w.scheduler.tick(task.id);
    expect(w.started).toHaveLength(0);
    expect(task.state('S1')).toBe('ready');
  });

  it('only considers agents named in roles.implementers (or with the role when none are listed)', async () => {
    const w = world({ cfg: config({}, { implementers: ['codex'] }) });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    await w.scheduler.tick(task.id);
    expect(w.started.map((s) => s.agentId)).toEqual(['codex', 'codex']);
    expect(task.state('S3')).toBe('ready');
  });
});

describe('no healthy agent', () => {
  it('blocks ready subtasks with reason no_agent and stops', async () => {
    const w = world();
    w.health.set('claude', false);
    w.health.set('codex', false);
    const task = await runningTask(roots('S1', 'S2'));
    await w.scheduler.tick(task.id);
    expect(w.started).toHaveLength(0);
    expect(task.state('S1')).toBe('blocked');
    expect(task.state('S2')).toBe('blocked');
    const blocked = emitted.filter(
      (e) => e.type === 'subtask.state_changed' && (e.payload as { to: string }).to === 'blocked',
    );
    expect(blocked).toHaveLength(2);
    expect(blocked[0]?.payload).toMatchObject({ from: 'ready', to: 'blocked', reason: 'no_agent' });
  });

  it('treats an untrusted agent as unhealthy', async () => {
    const w = world({ agents: [{ ...agent('claude', ['implementer']), untrusted: true }] });
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('blocked');
  });

  it('does not block when agents are healthy but busy', async () => {
    const w = world({ agents: [agent('claude', ['implementer'], 1)] });
    w.registry.acquire('claude');
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('ready');
  });

  it('never blocks on unknown health: a config reload during the tick makes the agent unknown, not unhealthy', async () => {
    const ref: { registry?: AgentRegistry } = {};
    let reloads = 0;
    const w = world({
      agents: [agent('solo', ['implementer'], 9)],
      cfg: config({ maxParallelRuns: 9 }, { implementers: ['solo'] }),
      start: async () => {
        reloads++;
        ref.registry?.update([{ ...agent('solo', ['implementer'], 9), args: [`reload-${reloads}`] }]);
      },
    });
    ref.registry = w.registry;
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    await w.scheduler.tick(task.id);
    expect(['S1', 'S2', 'S3'].map((k) => task.state(k))).not.toContain('blocked');
    expect(task.state('S1')).toBe('in_progress');
    expect(w.probes.length).toBeGreaterThan(1);
  });

  it('waits instead of blocking when health is still unknown after the bounded re-probes', async () => {
    const ref: { registry?: AgentRegistry } = {};
    let reloads = 0;
    const w = world({
      agents: [agent('solo', ['implementer'], 9)],
      cfg: config({ maxParallelRuns: 9 }, { implementers: ['solo'] }),
      start: async () => {
        reloads++;
        ref.registry?.update([{ ...agent('solo', ['implementer'], 9), args: [`reload-${reloads}`] }]);
      },
    });
    ref.registry = w.registry;
    const task = await runningTask(roots('S1', 'S2', 'S3', 'S4', 'S5', 'S6'));
    await w.scheduler.tick(task.id);
    const states = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map((k) => task.state(k));
    expect(states).not.toContain('blocked');
    expect(states).toContain('ready');
    await w.scheduler.tick(task.id);
    expect(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map((k) => task.state(k))).not.toContain('blocked');
  });

  it('does not block while a probe of another tick is still running', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const registry = new AgentRegistry([agent('solo', ['implementer'], 9)], {
      probe: async () => {
        await gate;
        return { ready: true, installed: true, authenticated: 'unknown' };
      },
    });
    const scheduler = new Scheduler({
      taskService: service,
      registry,
      config: config({}, { implementers: ['solo'] }),
      startSubtask: async (id) => {
        await service.transitionSubtask(id, 'in_progress');
      },
    });
    const a = await runningTask(roots('S1'));
    const b = await runningTask(roots('S1'));
    const ticks = Promise.all([scheduler.tick(a.id), scheduler.tick(b.id)]);
    finish();
    await ticks;
    expect(a.state('S1')).toBe('in_progress');
    expect(b.state('S1')).toBe('in_progress');
  });

  it('leaves a subtask ready when the task was paused before the blocked write could happen', async () => {
    const w = world();
    w.health.set('claude', false);
    w.health.set('codex', false);
    const task = await runningTask(roots('S1'));
    // The pause takes the TaskService lock first; the guarded blocked write then finds a paused task.
    const racing = {
      getTask: (id: string) => service.getTask(id),
      transitionSubtask: (...args: Parameters<TaskService['transitionSubtask']>) => {
        void service.transitionTask(task.id, 'paused');
        return service.transitionSubtask(...args);
      },
    };
    const scheduler = new Scheduler({
      taskService: racing,
      registry: w.registry,
      config: config(),
      startSubtask: w.startSubtask,
    });
    await scheduler.tick(task.id);
    expect(task.state('S1')).toBe('ready');
    expect(service.getTask(task.id).task.state).toBe('paused');
  });

  it('does not count a failed acquire as an offer: the subtask is tried again in the same tick', async () => {
    const w = world({
      agents: [agent('solo', ['implementer'], 1)],
      cfg: config({}, { implementers: ['solo'] }),
    });
    const task = await runningTask(roots('S1'));
    let first = true;
    const realAcquire = w.registry.acquire.bind(w.registry);
    w.registry.acquire = (id: string) => {
      if (first) {
        first = false;
        return false;
      }
      return realAcquire(id);
    };
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('in_progress');
  });
});

describe('task state', () => {
  it('does not schedule or touch subtasks of a paused task, then resumes scheduling', async () => {
    const w = world();
    w.health.set('claude', false);
    w.health.set('codex', false);
    const task = await runningTask(roots('S1'));
    await service.transitionTask(task.id, 'paused');
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('ready');
    expect(w.probes).toEqual([]);

    w.health.set('codex', true);
    await service.transitionTask(task.id, 'running');
    await w.scheduler.tick(task.id);
    expect(w.started.map((s) => s.agentId)).toEqual(['codex']);
  });

  it.each(['cancelled', 'failed'] as const)('ignores a %s task', async (to) => {
    const w = world();
    const task = await runningTask(roots('S1'));
    await service.transitionTask(task.id, to);
    await w.scheduler.tick(task.id);
    expect(w.started).toHaveLength(0);
  });

  it('ignores a task that is not running yet', async () => {
    const w = world();
    const draft = await service.createTask({ title: 't', description: 'd', mode: 'step' });
    await w.scheduler.tick(draft.id);
    expect(w.started).toHaveLength(0);
  });
});

describe('re-entrancy', () => {
  it('starts each subtask once when ticks for the same task overlap', async () => {
    let gate = 0;
    const w = world({
      cfg: config({ maxParallelRuns: 9 }),
      start: () => new Promise((resolve) => setTimeout(resolve, 5 + gate++)),
    });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    await Promise.all([w.scheduler.tick(task.id), w.scheduler.tick(task.id), w.scheduler.tick(task.id)]);
    expect(startedKeys(w).sort()).toEqual(['S1', 'S2', 'S3']);
    expect(w.registry.activeRuns('codex') + w.registry.activeRuns('claude')).toBe(3);
  });

  it('does not let a slow start of one task hold up another task', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let slowId = '';
    const w = world({ start: (id) => (id === slowId ? hold : Promise.resolve()) });
    const slow = await runningTask(roots('S1'));
    const fast = await runningTask(roots('S2'));
    slowId = slow.sub('S1');
    const first = w.scheduler.tick(slow.id);
    await w.scheduler.tick(fast.id);
    expect(startedKeys(w)).toEqual(['S2']);
    release();
    await first;
    expect(startedKeys(w)).toEqual(['S2', 'S1']);
  });

  it('probes health once, then serves later ticks from the cache', async () => {
    const w = world();
    const task = await runningTask(roots('S1', 'S2'));
    await w.scheduler.tick(task.id);
    await w.scheduler.tick(task.id);
    expect(w.probes.sort()).toEqual(['claude', 'codex']);
  });

  it('a tick with only an unwanted agy unknown does not probe', async () => {
    const agents = [agent('claude', ['planner', 'implementer', 'reviewer']), agent('agy', ['reviewer'])];
    const w = world({ agents, wanted: () => false });
    await w.registry.ensureHealth(); // everything a default probe covers is now known; agy stays unknown
    expect(w.registry.healthState('agy')).toBe('unknown');
    const ensure = vi.spyOn(w.registry, 'ensureHealth');
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(ensure).not.toHaveBeenCalled();
    expect(task.state('S1')).toBe('in_progress');
  });

  it('a tick still probes agy when it is wanted', async () => {
    const agents = [agent('claude', ['planner', 'implementer', 'reviewer']), agent('agy', ['reviewer'])];
    const w = world({ agents, wanted: (id) => id === 'agy' });
    await w.registry.ensureHealth(['claude']);
    const ensure = vi.spyOn(w.registry, 'ensureHealth');
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(ensure.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(w.registry.healthState('agy')).toBe('healthy');
  });

  it('releases the slot and leaves the subtask ready when startSubtask throws, retrying on the next tick', async () => {
    let fail = true;
    const logged: string[] = [];
    const w = world({
      start: async () => {
        if (fail) throw new Error('boom');
      },
    });
    const scheduler = new Scheduler({
      taskService: service,
      registry: w.registry,
      config: config(),
      startSubtask: w.startSubtask,
      logger: { warn: (m: string) => void logged.push(m) } as never,
    });
    const task = await runningTask(roots('S1'));
    await scheduler.tick(task.id);
    expect(task.state('S1')).toBe('ready');
    expect(w.registry.activeRuns('codex')).toBe(0);
    expect(logged).toEqual(['scheduler: startSubtask failed']);

    fail = false;
    await scheduler.tick(task.id);
    expect(task.state('S1')).toBe('in_progress');
  });

  it('does not offer a subtask twice in one tick if startSubtask leaves it ready', async () => {
    const calls: string[] = [];
    const w = world();
    const scheduler = new Scheduler({
      taskService: service,
      registry: w.registry,
      config: config(),
      startSubtask: async (id) => void calls.push(id),
    });
    const task = await runningTask(roots('S1'));
    await scheduler.tick(task.id);
    expect(calls).toEqual([task.sub('S1')]);
  });

  it('follows a config getter', async () => {
    let current = config({ maxParallelRuns: 1 });
    const w = world();
    const scheduler = new Scheduler({
      taskService: service,
      registry: w.registry,
      config: () => current,
      startSubtask: w.startSubtask,
    });
    const task = await runningTask(roots('S1', 'S2'));
    await scheduler.tick(task.id);
    expect(w.started).toHaveLength(1);
    current = config({ maxParallelRuns: 2 });
    await scheduler.tick(task.id);
    expect(w.started).toHaveLength(2);
  });
});

describe('pickReviewer', () => {
  const registryWith = async (agents: AgentConfig[], unhealthy: string[] = []) => {
    const registry = new AgentRegistry(agents, {
      probe: async (c) => ({ ready: !unhealthy.includes(c.id), installed: true, authenticated: 'unknown' }),
      wanted: () => true,
    });
    await registry.ensureHealth();
    return registry;
  };
  const make = (
    registry: AgentRegistry,
    cfg: ConfigV1,
    selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
  ) =>
    new Scheduler({
      taskService: service,
      registry,
      config: cfg,
      startSubtask: async () => {},
      selector,
    });
  const sub = { id: 'S', taskId: 'T' };
  const all = [
    agent('claude', ['implementer', 'reviewer']),
    agent('codex', ['implementer', 'reviewer']),
    agent('agy', ['reviewer']),
  ];

  it('is never the implementer when different reviewers are required', async () => {
    const s = make(await registryWith(all), config({}, { reviewers: ['claude', 'codex'] }));
    expect(s.pickReviewer(sub, 'claude')?.agentId).toBe('codex');
    expect(s.pickReviewer(sub, 'codex')?.agentId).toBe('claude');
  });

  it('prefers a different provider when the same-provider agent is listed first', async () => {
    const agents = [
      agent('custom', ['reviewer']),
      agent('claude', ['reviewer']),
      agent('codex', ['reviewer']),
    ];
    const s = make(
      await registryWith(agents),
      config({ requireDifferentReviewer: false }, { reviewers: ['claude', 'codex', 'custom'] }),
    );
    expect(s.pickReviewer(sub, 'claude')?.agentId).toBe('codex');
  });

  it('may reuse the implementer when allowed and nobody else qualifies', async () => {
    const s = make(
      await registryWith(all),
      config({ requireDifferentReviewer: false }, { reviewers: ['claude'] }),
    );
    expect(s.pickReviewer(sub, 'claude')?.agentId).toBe('claude');
  });

  it('picks an implementer for a task-level run: healthy, least loaded, configured order', async () => {
    const registry = await registryWith(
      [agent('claude', ['implementer'], 1), agent('codex', ['implementer'], 1), agent('agy', ['reviewer'])],
      ['agy'],
    );
    const s = make(registry, config({}, { implementers: ['codex', 'claude', 'agy'] }));
    expect(s.pickImplementer()).toBe('codex');
    expect(registry.acquire('codex')).toBe(true);
    expect(s.pickImplementer()).toBe('claude');
    expect(registry.acquire('claude')).toBe(true);
    // Everyone busy: the first healthy one, to wait for.
    expect(s.pickImplementer()).toBe('codex');
    expect(s.pickImplementer({ exclude: ['codex', 'claude'] })).toBeUndefined();
  });

  it('is undefined when different reviewers are required and none exists', async () => {
    const s = make(await registryWith(all), config({}, { reviewers: ['claude'] }));
    expect(s.pickReviewer(sub, 'claude')).toBeUndefined();
  });

  it('skips unhealthy agents and agents without the reviewer role', async () => {
    const s = make(await registryWith(all, ['codex']), config({}, { reviewers: ['codex', 'claude', 'agy'] }));
    expect(s.pickReviewer(sub, 'claude')?.agentId).toBe('agy');
    const noRole = make(
      await registryWith([agent('claude', ['implementer']), agent('codex', ['implementer'])]),
      config({}, { reviewers: ['codex'] }),
    );
    expect(noRole.pickReviewer(sub, 'claude')).toBeUndefined();
  });

  it('leaves out the reviewers named in exclude, then has none', async () => {
    const s = make(await registryWith(all), config({}, { reviewers: ['claude', 'codex', 'agy'] }));
    expect(s.pickReviewer(sub, 'claude', { exclude: ['codex'] })?.agentId).toBe('agy');
    expect(s.pickReviewer(sub, 'claude', { exclude: ['codex', 'agy'] })).toBeUndefined();
  });

  it('limits the pick to the agent named in agentId', async () => {
    const s = make(await registryWith(all), config({}, { reviewers: ['claude', 'codex', 'agy'] }));
    expect(s.pickReviewer(sub, 'claude', { agentId: 'agy' })?.agentId).toBe('agy');
    expect(s.pickReviewer(sub, 'claude', { agentId: 'agy', exclude: ['agy'] })).toBeUndefined();
    expect(s.pickReviewer(sub, 'claude', { agentId: 'nobody' })).toBeUndefined();
  });

  it('falls back to the same provider when it is all there is', async () => {
    const agents = [agent('claude', ['reviewer']), agent('claude-2', ['reviewer'])];
    const s = make(await registryWith(agents), config({}, { reviewers: ['claude-2'] }));
    expect(s.pickReviewer(sub, 'claude')?.agentId).toBe('claude-2');
  });

  it('one agent, two models: implementer 9router:ds/x, reviewer 9router:cx/y is allowed', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'cx/y': { tier: 'quality' as const, provider: 'openai' },
        'ds/x': { tier: 'balanced' as const, provider: 'deepseek' },
      },
    };
    const s = make(await registryWith([routerAgent]), config({}, { reviewers: ['9router'] }));
    const reviewer = s.pickReviewer(sub, { agentId: '9router', model: 'ds/x' });
    expect(reviewer).toEqual({ agentId: '9router', model: 'cx/y', source: 'auto' });
  });

  it('reviewer prefers another provider: implementer ds → reviewer picks cx over second ds model', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'ds/b': { tier: 'balanced' as const, provider: 'deepseek' },
        'cx/c': { tier: 'balanced' as const, provider: 'openai' },
      },
    };
    const s = make(
      await registryWith([routerAgent]),
      config({ requireDifferentReviewer: false }, { reviewers: ['9router'] }),
    );
    const reviewer = s.pickReviewer(sub, { agentId: '9router', model: 'ds/a' });
    expect(reviewer?.model).toBe('cx/c');
  });

  it('without modelTiers the old rule holds: claude implementer is never claude reviewer', async () => {
    const s = make(await registryWith(all), config({}, { reviewers: ['claude'] }));
    expect(s.pickReviewer(sub, { agentId: 'claude', model: null })).toBeUndefined();
  });

  it('same pair is never chosen; modelByKind.review equal to implement pair moves to next candidate, none → undefined', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'ds/x': { tier: 'balanced' as const, provider: 'deepseek' },
      },
      modelByKind: {
        review: 'ds/x',
      },
    };
    const s = make(await registryWith([routerAgent]), config({}, { reviewers: ['9router'] }));
    expect(s.pickReviewer(sub, { agentId: '9router', model: 'ds/x' })).toBeUndefined();
  });

  it('exclude takes pairs', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'cx/y': { tier: 'quality' as const, provider: 'openai' },
        'gemini/z': { tier: 'quality' as const, provider: 'google' },
      },
    };
    const s = make(await registryWith([routerAgent]), config({}, { reviewers: ['9router'] }));
    const r1 = s.pickReviewer(
      sub,
      { agentId: 'other', model: null },
      { exclude: [{ agentId: '9router', model: 'cx/y' }] },
    );
    expect(r1).toEqual({ agentId: '9router', model: 'gemini/z', source: 'auto' });
  });

  it('a string exclude removes the whole agent', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'cx/y': { tier: 'quality' as const, provider: 'openai' },
        'gemini/z': { tier: 'quality' as const, provider: 'google' },
      },
    };
    const s = make(await registryWith([routerAgent]), config({}, { reviewers: ['9router'] }));
    expect(s.pickReviewer(sub, { agentId: 'other', model: null })).toMatchObject({
      agentId: '9router',
    });
    const byId = s.pickReviewer(sub, { agentId: 'other', model: null }, { exclude: ['9router'] });
    expect(byId).toBeUndefined();
  });

  it('a null-model pair excludes only the default pair of a tiered agent', async () => {
    const routerAgent = {
      ...agent('9router', ['implementer', 'reviewer']),
      modelTiers: {
        'cx/y': { tier: 'quality' as const, provider: 'openai' },
        'gemini/z': { tier: 'quality' as const, provider: 'google' },
      },
    };
    const s = make(await registryWith([routerAgent]), config({}, { reviewers: ['9router'] }));
    const r = s.pickReviewer(
      sub,
      { agentId: 'other', model: null },
      { exclude: [{ agentId: '9router', model: null }] },
    );
    expect(r).toMatchObject({ agentId: '9router', model: 'cx/y' });
  });

  it('a model pair of an agent without modelTiers falls back to its default model', async () => {
    const rAgent = {
      ...agent('r', ['reviewer']),
      modelByKind: { review: 'x' },
      model: 'y',
    };
    const s = make(await registryWith([rAgent]), config({}, { reviewers: ['r'] }));
    const r = s.pickReviewer(
      sub,
      { agentId: 'other', model: null },
      { exclude: [{ agentId: 'r', model: 'x' }], agentId: 'r' },
    );
    expect(r).toMatchObject({ agentId: 'r', model: 'y' });
  });

  it('a reviewer whose configured model failed is not picked again with the default', async () => {
    const codex = { ...agent('codex', ['reviewer']), model: 'gpt-5' };
    const claude = agent('claude', ['reviewer']);
    const s = make(await registryWith([codex, claude]), config({}, { reviewers: ['codex', 'claude'] }));
    expect(
      s.pickReviewer(sub, { agentId: 'impl', model: null }, { exclude: [{ agentId: 'codex', model: 'gpt-5' }] }),
    ).toMatchObject({ agentId: 'claude' });

    const onlyCodex = make(await registryWith([codex]), config({}, { reviewers: ['codex'] }));
    expect(
      onlyCodex.pickReviewer(
        sub,
        { agentId: 'impl', model: null },
        { exclude: [{ agentId: 'codex', model: 'gpt-5' }] },
      ),
    ).toBeUndefined();
  });

  it('a reviewer whose default model only cools down still runs with model null', async () => {
    const codex = { ...agent('codex', ['reviewer']), model: 'gpt-5' };
    const claude = agent('claude', ['reviewer']);
    const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
    selector.coolDown('codex', 'gpt-5');
    const s = make(
      await registryWith([codex, claude]),
      config({}, { reviewers: ['codex', 'claude'] }),
      selector,
    );
    expect(s.pickReviewer(sub, { agentId: 'impl', model: null })).toEqual({
      agentId: 'codex',
      model: null,
      source: 'default',
    });
  });

  it('a reviewer that already ran with model null while its default cooled down is not picked again', async () => {
    const codex = { ...agent('codex', ['reviewer']), model: 'gpt-5' };
    const claude = agent('claude', ['reviewer']);
    const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
    selector.coolDown('codex', 'gpt-5');
    const s = make(
      await registryWith([codex, claude]),
      config({}, { reviewers: ['codex', 'claude'] }),
      selector,
    );
    expect(
      s.pickReviewer(sub, { agentId: 'impl', model: null }, { exclude: [{ agentId: 'codex', model: null }] }),
    ).toMatchObject({ agentId: 'claude' });
  });

  it('a reviewer with modelTiers but no default model does not return null after its only model failed', async () => {
    const tiered = {
      ...agent('tiered', ['reviewer']),
      model: undefined,
      modelTiers: { A: { tier: 'balanced' as const, provider: 'p' } },
    };
    const s = make(await registryWith([tiered]), config({}, { reviewers: ['tiered'] }));
    expect(
      s.pickReviewer(sub, { agentId: 'impl', model: null }, { exclude: [{ agentId: 'tiered', model: 'A' }] }),
    ).toBeUndefined();
  });
});

describe('excluded agents', () => {
  it('never starts a subtask on an agent excluded for it, preferred or not', async () => {
    const excluded = new Map<string, string[]>();
    const w = world({ excludedAgents: (id) => excluded.get(id) ?? [] });
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S1', [], { preferredAgent: 'claude' }), spec('S2')],
    });
    excluded.set(task.sub('S1'), ['claude']);
    excluded.set(task.sub('S2'), ['codex']);
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([
      { subtaskId: task.sub('S1'), agentId: 'codex' },
      { subtaskId: task.sub('S2'), agentId: 'claude' },
    ]);
  });

  it('blocks a subtask whose every healthy implementer is excluded', async () => {
    const w = world({ excludedAgents: () => ['claude', 'codex'] });
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(w.started).toHaveLength(0);
    expect(task.state('S1')).toBe('blocked');
  });

  it('implementerAvailability tells start, wait and block apart from cached health', async () => {
    const excluded: string[] = [];
    const w = world({
      agents: [agent('claude', ['implementer'], 1), agent('codex', ['implementer'], 1)],
      excludedAgents: () => excluded,
    });
    const task = await runningTask(roots('S1'));
    await w.registry.ensureHealth();
    expect(w.scheduler.implementerAvailability(task.id, task.sub('S1'))).toBe('start');
    excluded.push('claude');
    w.registry.acquire('codex');
    expect(w.scheduler.implementerAvailability(task.id, task.sub('S1'))).toBe('wait');
    excluded.push('codex');
    expect(w.scheduler.implementerAvailability(task.id, task.sub('S1'))).toBe('block');
  });
});

describe('engaged subtasks', () => {
  it('counts a subtask the run-completion path still works on as a slot, once', async () => {
    const engaged = new Set<string>();
    const w = world({ cfg: config({ maxParallelRuns: 2 }), engagedSubtasks: () => engaged });
    const task = await runningTask(roots('S1', 'S2', 'S3'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2']);

    // S1's run ended but its flow goes on (a retry is coming): its slot stays taken.
    engaged.add(task.sub('S1'));
    engaged.add(task.sub('S2'));
    finishRun(w, task.sub('S1'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2']);

    engaged.delete(task.sub('S1'));
    await w.scheduler.tick(task.id);
    expect(startedKeys(w)).toEqual(['S1', 'S2', 'S3']);
  });
});

describe('task pins', () => {
  it('starts implement on the pinned agent even when the plan prefers another', async () => {
    const task = await runningTask({
      summary: 's',
      subtasks: [spec('S1', [], { preferredAgent: 'claude' })],
    });
    const w = world({
      taskModels: () => ({ implement: { agent: 'codex', model: 'm' } }),
    });
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([{ subtaskId: task.sub('S1'), agentId: 'codex' }]);
  });

  it('waits while the pinned implementer is busy instead of using another agent', async () => {
    const w = world({
      agents: [
        agent('claude', ['implementer', 'reviewer'], 2),
        agent('codex', ['implementer', 'reviewer'], 1),
      ],
      taskModels: () => ({ implement: { agent: 'codex', model: 'm' } }),
    });
    w.registry.acquire('codex');
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(w.started).toEqual([]);
    expect(task.state('S1')).toBe('ready');
  });

  it('blocks when the pinned implementer is unhealthy', async () => {
    const w = world({
      taskModels: () => ({ implement: { agent: 'codex', model: 'm' } }),
    });
    w.health.set('codex', false);
    await w.registry.ensureHealth();
    const task = await runningTask(roots('S1'));
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('blocked');
    const blocked = emitted.filter(
      (e) => e.type === 'subtask.state_changed' && (e.payload as { to: string }).to === 'blocked',
    );
    expect(blocked.at(-1)?.payload).toMatchObject({ from: 'ready', to: 'blocked', reason: NO_AGENT_REASON });
    expect(w.scheduler.implementerAvailability(task.id, task.sub('S1'))).toBe('block');
  });

  it('blocks when the pinned implementer was excluded by a reassign', async () => {
    const task = await runningTask(roots('S1'));
    const w = world({
      taskModels: () => ({ implement: { agent: 'codex', model: 'm' } }),
      excludedAgents: () => ['codex'],
    });
    await w.scheduler.tick(task.id);
    expect(task.state('S1')).toBe('blocked');
  });

  it('pickReviewer takes only the pinned review agent', async () => {
    const registry = new AgentRegistry([
      agent('rev-a', ['reviewer']),
      agent('rev-b', ['reviewer']),
    ], {
      probe: async (c) => ({ ready: c.id !== 'rev-unhealthy', installed: true, authenticated: 'unknown' }),
    });
    await registry.ensureHealth();
    const s = new Scheduler({
      taskService: service,
      registry,
      config: config({}, { reviewers: ['rev-a', 'rev-b'] }),
      startSubtask: async () => {},
      selector: new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
      taskModels: () => ({ review: { agent: 'rev-b', model: 'x' } }),
    });
    const sub = { id: 'S', taskId: 'T' };
    expect(s.pickReviewer(sub, 'impl')).toEqual({ agentId: 'rev-b', model: 'x', source: 'task' });

    // b unhealthy -> undefined
    const regWithUnhealthy = new AgentRegistry([
      agent('rev-a', ['reviewer']),
      agent('rev-b', ['reviewer']),
    ], {
      probe: async (c) => ({ ready: c.id !== 'rev-b', installed: true, authenticated: 'unknown' }),
    });
    await regWithUnhealthy.ensureHealth();
    const sUnhealthy = new Scheduler({
      taskService: service,
      registry: regWithUnhealthy,
      config: config({}, { reviewers: ['rev-a', 'rev-b'] }),
      startSubtask: async () => {},
      selector: new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
      taskModels: () => ({ review: { agent: 'rev-b', model: 'x' } }),
    });
    expect(sUnhealthy.pickReviewer(sub, 'impl')).toBeUndefined();
  });

  it('pickImplementer honours agentId', async () => {
    const healthyReg = new AgentRegistry([
      agent('claude', ['implementer'], 1),
      agent('codex', ['implementer'], 1),
    ], {
      probe: async () => ({ ready: true, installed: true, authenticated: 'unknown' }),
    });
    await healthyReg.ensureHealth();
    const sHealthy = new Scheduler({
      taskService: service,
      registry: healthyReg,
      config: config({}, { implementers: ['claude'] }),
      startSubtask: async () => {},
      selector: new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
    });
    expect(sHealthy.pickImplementer({ agentId: 'codex' })).toBe('codex');

    const unhealthyReg = new AgentRegistry([
      agent('claude', ['implementer'], 1),
      agent('codex', ['implementer'], 1),
    ], {
      probe: async (c) => ({ ready: c.id !== 'codex', installed: true, authenticated: 'unknown' }),
    });
    await unhealthyReg.ensureHealth();
    const sUnhealthy = new Scheduler({
      taskService: service,
      registry: unhealthyReg,
      config: config({}, { implementers: ['claude'] }),
      startSubtask: async () => {},
      selector: new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
    });
    expect(sUnhealthy.pickImplementer({ agentId: 'codex' })).toBeUndefined();
  });
});

describe('providerOf', () => {
  it('maps the built-in families and leaves custom agents as their own provider', () => {
    expect(providerOf('claude')).toBe('anthropic');
    expect(providerOf('codex')).toBe('openai');
    expect(providerOf('agy')).toBe('google');
    expect(providerOf('my-agent')).toBe('my-agent');
  });
});
