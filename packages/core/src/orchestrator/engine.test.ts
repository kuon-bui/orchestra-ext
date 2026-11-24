import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { ErrorCodes } from '@orchestra/protocol';
import type {
  AgentRole,
  ConfigV1,
  CoreEvent,
  HealthStatus,
  ModelTier,
  PlanV1,
  RunKind,
  RunRecord,
  SubtaskRecord,
  TaskRecord,
} from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoApprove, fakeMerge } from '../../test/helpers/engine-stubs.ts';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import type { LoadedConfig } from '../config/load.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { readTranscript } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import type { Clock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import type { EventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager, WorktreeResetError } from '../workspace/workspace-manager.ts';
import { newId } from '../util/ids.ts';
import type { AgentConfig } from '../agents/registry.ts';
import { Engine } from './engine.ts';
import type { EngineModules, Integrator, ReviewEngine } from './engine.ts';

// Every run spawns the mock agent (a real Node process).
vi.setConfig({ testTimeout: 60_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let engine: Engine | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-engine-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  engine = undefined;
});

afterEach(async () => {
  if (engine) {
    await engine.settled();
    engine.dispose();
  }
  store.close();
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Scenario = string | object;
type AgentSpec = {
  scenario: Scenario;
  maxConcurrent?: number;
  model?: string;
  modelTiers?: Record<string, { tier: ModelTier; provider?: string }>;
  modelByKind?: Partial<Record<RunKind, string>>;
  /** Shares one prompt counter across the agent's processes, so `prompts[n]` is its n-th run. */
  stateful?: boolean;
  /** Replaces the mock agent's executable (an agent that cannot be started). */
  command?: string;
};

const IMPLEMENT = 'implement-per-subtask';
let scenarioCount = 0;

function scenarioFile(scenario: Scenario): string {
  if (typeof scenario === 'string') return scenarioPath(scenario);
  const file = path.join(home, `scenario-${++scenarioCount}.json`);
  writeFileSync(file, JSON.stringify(scenario));
  return file;
}

function mockAgent(id: string, spec: AgentSpec, roles: AgentRole[]) {
  return {
    transport: 'acp' as const,
    command: spec.command ?? process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: {
      ORCHESTRA_MOCK_SCENARIO: scenarioFile(spec.scenario),
      ...(spec.stateful ? { ORCHESTRA_MOCK_STATE_FILE: path.join(home, `state-${id}`) } : {}),
    },
    roles,
    maxConcurrent: spec.maxConcurrent ?? 2,
    model: spec.model,
    modelTiers: spec.modelTiers,
    modelByKind: spec.modelByKind,
  };
}

const subtask = (key: string, dependsOn: string[] = [], extra: Partial<PlanV1['subtasks'][number]> = {}) => ({
  key,
  title: `Subtask ${key}`,
  description: `Write src/${key}.txt.`,
  paths: [`src/${key}.txt`],
  acceptance: [`src/${key}.txt exists`],
  dependsOn,
  ...extra,
});

const planOf = (...subtasks: ReturnType<typeof subtask>[]): PlanV1 => ({ summary: 'test plan', subtasks });

type Harness = {
  engine: Engine;
  sleeps: number[];
  releases: string[];
  /** Changes the config the way a reload does: listeners of the config service are told. */
  reload: (change: (config: ConfigV1) => ConfigV1) => void;
  health: Map<string, boolean>;
  workspace: WorkspaceManager;
  bus: EventBus;
};

function start(opts: {
  agents: Record<string, AgentSpec>;
  plan: PlanV1;
  /** The planner's own scenario, when it should do more than answer with `plan`. */
  planner?: Scenario;
  /** Further agents with the planner role only, by id. */
  planners?: Record<string, Scenario>;
  maxParallelRuns?: number;
  limits?: ConfigV1['limits'];
  rateLimitDelaysMs?: number[];
  clock?: Clock;
  reviewEngine?: (modules: EngineModules) => ReviewEngine;
  integrator?: (modules: EngineModules) => Integrator;
  probe?: (config: AgentConfig) => Promise<HealthStatus>;
}): Harness {
  const implementers = Object.keys(opts.agents);
  const config: ConfigV1 = {
    version: 1,
    agents: {
      planner: mockAgent('planner', { scenario: opts.planner ?? { prompts: [[{ result: opts.plan }]] } }, [
        'planner',
      ]),
      ...Object.fromEntries(
        Object.entries(opts.planners ?? {}).map(([id, scenario]) => [id, mockAgent(id, { scenario }, ['planner'])]),
      ),
      ...Object.fromEntries(
        Object.entries(opts.agents).map(([id, spec]) => [id, mockAgent(id, spec, ['implementer'])]),
      ),
    },
    roles: { planner: 'planner', implementers, reviewers: [] },
    orchestration: { mode: 'auto', maxParallelRuns: opts.maxParallelRuns ?? 3, maxReviewRounds: 2 },
    limits: opts.limits ?? {},
    git: { branchPrefix: 'orchestra/' },
  };
  let loaded: LoadedConfig = {
    config,
    errors: [],
    warnings: [],
    sources: [],
    untrustedAgents: [],
    untrustedVerify: false,
  };
  const listeners = new Set<(loaded: LoadedConfig) => void>();
  const reload = (change: (config: ConfigV1) => ConfigV1) => {
    loaded = { ...loaded, config: change(loaded.config) };
    for (const listener of listeners) listener(loaded);
  };
  const health = new Map<string, boolean>();
  const bus = createEventBus();
  const logger = createTestLogger();
  const sleeps: number[] = [];
  const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  const created = new Engine({
    store,
    bus,
    workspace,
    configService: {
      get: () => loaded,
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    broker: createPermissionBroker({
      store,
      publisher: createEventPublisher(store, bus),
      clock: opts.clock ?? systemClock,
      asker: async () => 'deny',
      logger,
    }),
    logger,
    clock: opts.clock,
    reviewEngine: opts.reviewEngine ?? autoApprove,
    integrator: opts.integrator ?? fakeMerge,
    registryOptions: {
      // Tests use `agy` as the id of a mock agent: probe every agent by default.
      wanted: () => true,
      probe: opts.probe ?? (async (c) => {
        const ready = health.get(c.id) ?? true;
        return { ready, installed: true, authenticated: 'unknown', detail: ready ? 'ok' : 'down' };
      }),
    },
    rateLimitDelaysMs: opts.rateLimitDelaysMs ?? [1, 1, 1],
    sleep: (ms, signal) => {
      sleeps.push(ms);
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  });
  const releases: string[] = [];
  const release = created.registry.release.bind(created.registry);
  vi.spyOn(created.registry, 'release').mockImplementation((id) => {
    releases.push(id);
    release(id);
  });
  created.start();
  engine = created;
  return { engine: created, sleeps, releases, reload, health, workspace, bus };
}

const newTask = (h: Harness, mode: 'auto' | 'step' = 'auto'): Promise<TaskRecord> =>
  h.engine.taskService.createTask({ title: 'Engine test', description: 'Do the subtasks', mode });

async function runTask(h: Harness): Promise<TaskRecord> {
  const task = await newTask(h);
  await h.engine.settled();
  return task;
}

const events = (taskId: string, type?: string): CoreEvent[] =>
  store.events.since(0, taskId).filter((e) => type === undefined || e.type === type);

const taskOf = (taskId: string) => store.tasks.get(taskId)!;

const subtaskOf = (taskId: string, key: string): SubtaskRecord =>
  store.subtasks.listByTask(taskId).find((s) => s.key === key)!;

const runsOf = (taskId: string, key?: string): RunRecord[] => {
  const id = key === undefined ? undefined : subtaskOf(taskId, key).id;
  return store.runs
    .listByTask(taskId)
    .filter((r) => r.kind !== 'plan' && (id === undefined || r.subtaskId === id));
};

const lastReason = (taskId: string, type: 'task.state_changed' | 'subtask.state_changed', to: string) =>
  (
    events(taskId, type)
      .filter((e) => (e.payload as { to: string }).to === to)
      .at(-1)?.payload as { reason?: string } | undefined
  )?.reason;

const promptOf = (runId: string): string =>
  (readTranscript(repo.path, runId).find((r) => r.dir === 'in')?.data as { text: string }).text;

/** One release per flow (each `in_progress` transition) and no slot left taken. */
function expectSlotsBalanced(h: Harness, taskId: string): void {
  const flows = events(taskId, 'subtask.state_changed').filter(
    (e) => (e.payload as { to: string }).to === 'in_progress',
  );
  expect(h.releases).toHaveLength(flows.length);
  for (const id of h.engine.registry.ids()) expect(h.engine.registry.activeRuns(id)).toBe(0);
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The highest number of implement runs of the task that were active at the same time. */
function maxConcurrentRuns(taskId: string): number {
  const implementRuns = new Set(runsOf(taskId).map((r) => r.id));
  let active = 0;
  let max = 0;
  for (const e of events(taskId)) {
    if (!e.runId || !implementRuns.has(e.runId)) continue;
    if (e.type === 'run.started') max = Math.max(max, ++active);
    if (e.type === 'run.ended') active--;
  }
  return max;
}

const sleepThenImplement = (ms: number) => ({
  prompts: [
    [
      { sleep: ms },
      { writeFile: { path: 'src/{{subtaskKey}}.txt', content: '{{subtaskKey}} done\n', via: 'direct' } },
      { result: { status: 'done', summary: 'done', changedFiles: ['src'] } },
    ],
  ],
});

describe('implement flow', () => {
  it('runs independent subtasks in parallel up to maxParallelRuns, each committed on its own branch', async () => {
    const h = start({
      agents: { alpha: { scenario: sleepThenImplement(600), maxConcurrent: 3 } },
      plan: planOf(subtask('S1'), subtask('S2'), subtask('S3')),
      maxParallelRuns: 2,
    });
    const task = await runTask(h);

    expect(maxConcurrentRuns(task.id)).toBe(2);
    for (const key of ['S1', 'S2', 'S3']) {
      const s = subtaskOf(task.id, key);
      expect(s).toMatchObject({
        state: 'merged',
        assignedAgent: 'alpha',
        branch: `orchestra/${task.id}-${key}`,
      });
      expect(repo.git(['log', '-1', '--format=%s', s.branch!])).toBe(
        `[orchestra] ${key}: Subtask ${key} (alpha)`,
      );
      expect(repo.git(['rev-parse', s.branch!])).toBe(s.headCommit);
      expect(repo.git(['ls-tree', '-r', '--name-only', s.branch!])).toContain(`src/${key}.txt`);
      expect(s.report).toMatchObject({ status: 'done' });
    }
    expect(runsOf(task.id).map((r) => [r.kind, r.state])).toEqual([
      ['implement', 'succeeded'],
      ['implement', 'succeeded'],
      ['implement', 'succeeded'],
    ]);
    const started = events(task.id, 'run.started').map((e) => e.payload);
    expect(started.filter((p) => (p as { kind: string }).kind === 'implement')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'implement', mode: 'edit', agentId: 'alpha' }),
      ]),
    );
    expectSlotsBalanced(h, task.id);
  });

  it('starts a dependent subtask only after its dependency is merged, from the integration tip', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1'), subtask('S2', ['S1'])),
    });
    const task = await runTask(h);

    const s1 = subtaskOf(task.id, 'S1');
    const s2 = subtaskOf(task.id, 'S2');
    expect([s1.state, s2.state]).toEqual(['merged', 'merged']);
    const merged = events(task.id, 'subtask.state_changed').find(
      (e) =>
        (e.payload as { subtaskId: string; to: string }).subtaskId === s1.id &&
        (e.payload as { to: string }).to === 'merged',
    )!;
    const s2Started = events(task.id, 'run.started').find(
      (e) => (e.payload as { subtaskId: string }).subtaskId === s2.id,
    )!;
    expect(s2Started.seq).toBeGreaterThan(merged.seq);
    // S2's worktree was made from the integration branch, which already held S1's merged work.
    expect(existsSync(path.join(s2.worktreePath!, 'src', 'S1.txt'))).toBe(true);
    expect(repo.git(['ls-tree', '-r', '--name-only', task.integrationBranch])).toContain('src/S2.txt');
    expect(repo.git(['ls-tree', '-r', '--name-only', task.integrationBranch])).toContain('src/S1.txt');
    // The dependency's report reaches the dependent through the task file.
    expect(promptOf(runsOf(task.id, 'S2')[0]!.id)).toContain('ORCHESTRA_TASK.md');
    expectSlotsBalanced(h, task.id);
  });
});

describe('failure handling', () => {
  it('retries a crashed run once on the same agent from the last commit, stashing its changes', async () => {
    const h = start({
      agents: { alpha: { scenario: 'implement-crash-then-ok', stateful: true } },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const s1 = subtaskOf(task.id, 'S1');
    expect(s1.state).toBe('merged');
    expect(runsOf(task.id).map((r) => [r.agentId, r.state])).toEqual([
      ['alpha', 'failed'],
      ['alpha', 'succeeded'],
    ]);
    const files = repo.git(['ls-tree', '-r', '--name-only', s1.branch!]);
    expect(files).toContain('src/S1.txt');
    expect(files).not.toContain('src/S1-partial.txt');
    // The crashed run's changes are kept under an Orchestra ref, never in the user's stash list.
    const crashed = runsOf(task.id)[0]!.id;
    const ref = `refs/orchestra/stash/${crashed}`;
    expect(repo.git(['show', `${ref}:src/S1-partial.txt`])).toBe('half done');
    expect(repo.git(['stash', 'list'])).toBe('');
    const inReview = events(task.id, 'subtask.state_changed').find(
      (e) => (e.payload as { to: string }).to === 'in_review',
    );
    expect(inReview?.payload).toMatchObject({
      savedChanges: [{ runId: crashed, ref, commit: repo.git(['rev-parse', ref]) }],
    });
    expect(h.releases).toEqual(['alpha']);
    expectSlotsBalanced(h, task.id);
  });

  it('fails the subtask when the retry crashes too', async () => {
    const h = start({ agents: { alpha: { scenario: 'crash' } }, plan: planOf(subtask('S1')) });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toMatch(/^agent_failed: /);
    expect(runsOf(task.id)).toHaveLength(2);
    expectSlotsBalanced(h, task.id);
  });

  it('retries a timed-out run once on another implementer', async () => {
    const h = start({
      agents: { alpha: { scenario: 'hang' }, beta: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
      limits: { runIdleTimeoutSec: 0.5 },
    });
    const createWorktree = vi.spyOn(h.workspace, 'createWorktree');
    const task = await runTask(h);

    const s1 = subtaskOf(task.id, 'S1');
    expect(s1).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    // The second agent works in the worktree the first one had.
    expect(createWorktree.mock.calls.filter(([input]) => input.key === 'S1')).toHaveLength(1);
    const made = createWorktree.mock.calls.findIndex(([input]) => input.key === 'S1');
    expect(s1.worktreePath).toBe(await createWorktree.mock.results[made]?.value);
    expect(runsOf(task.id).map((r) => [r.agentId, r.state])).toEqual([
      ['alpha', 'timed_out'],
      ['beta', 'succeeded'],
    ]);
    expect(lastReason(task.id, 'subtask.state_changed', 'ready')).toBe('timed_out on alpha; reassigning');
    expect(repo.git(['log', '-1', '--format=%s', s1.branch!])).toBe('[orchestra] S1: Subtask S1 (beta)');
    expectSlotsBalanced(h, task.id);
  });

  it('fails the subtask with timed_out when the other implementer times out too', async () => {
    const h = start({
      agents: { alpha: { scenario: 'hang' }, beta: { scenario: 'hang' } },
      plan: planOf(subtask('S1')),
      limits: { runIdleTimeoutSec: 0.5 },
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toBe('timed_out');
    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'beta']);
    expectSlotsBalanced(h, task.id);
  });

  it('asks once for a corrected report and accepts it', async () => {
    const h = start({
      agents: { alpha: { scenario: 'implement-bad-report-then-ok', stateful: true } },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const s1 = subtaskOf(task.id, 'S1');
    expect(s1.state).toBe('merged');
    expect(s1.report).toMatchObject({ summary: 'Corrected the report.' });
    const [first, second] = runsOf(task.id);
    expect(runsOf(task.id)).toHaveLength(2);
    expect(promptOf(first!.id)).not.toContain('does not conform');
    expect(promptOf(second!.id)).toContain('does not conform to orchestra/report.v1');
    expect(h.releases).toEqual(['alpha']);
  });

  it('fails the subtask when the corrected report is invalid again', async () => {
    const h = start({ agents: { alpha: { scenario: 'bad-schema' } }, plan: planOf(subtask('S1')) });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toMatch(/^invalid_report: /);
    expect(runsOf(task.id)).toHaveLength(2);
    expectSlotsBalanced(h, task.id);
  });

  it('waits after a rate limit and retries the same agent', async () => {
    const h = start({
      agents: { alpha: { scenario: 'rate-limit-then-ok', stateful: true } },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [7, 8, 9],
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(runsOf(task.id).map((r) => [r.agentId, r.state])).toEqual([
      ['alpha', 'failed'],
      ['alpha', 'succeeded'],
    ]);
    expect(h.sleeps).toEqual([7]);
    expectSlotsBalanced(h, task.id);
  });

  it('gives a subtask that stays rate limited to another agent after three waits', async () => {
    const limited = { prompts: [[{ error: { message: 'You exceeded your current quota' } }]] };
    const h = start({
      agents: { alpha: { scenario: limited }, beta: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1, 2, 3],
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'alpha', 'alpha', 'alpha', 'beta']);
    expect(h.sleeps).toEqual([1, 2, 3]);
    expectSlotsBalanced(h, task.id);
  });

  it('pauses the task with a login hint when the agent is not signed in', async () => {
    const h = start({
      agents: { alpha: { scenario: { requireAuth: true, authFails: true, prompts: [[{ say: 'hi' }]] } } },
      plan: planOf(subtask('S1'), subtask('S2')),
      maxParallelRuns: 1,
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('paused');
    expect(lastReason(task.id, 'task.state_changed', 'paused')).toBe(
      'not_authenticated: alpha. Sign in to the alpha CLI.',
    );
    expect(subtaskOf(task.id, 'S1').state).toBe('ready');
    expect(subtaskOf(task.id, 'S2').state).toBe('ready');
    expect(runsOf(task.id)).toHaveLength(1);
    expectSlotsBalanced(h, task.id);
  });
});

describe('main-repo guard', () => {
  it('fails the task when a run modified the main repo and cancels the runs still in flight', async () => {
    const writer = {
      prompts: [
        [
          { writeFile: { path: path.join(repo.path, 'intruder.txt'), content: 'x', via: 'direct' } },
          { result: { status: 'done', summary: 'wrote outside', changedFiles: [] } },
        ],
      ],
    };
    const h = start({
      agents: {
        alpha: { scenario: writer, maxConcurrent: 1 },
        beta: { scenario: sleepThenImplement(20_000) },
      },
      plan: planOf(subtask('S1'), subtask('S2')),
    });
    const startedAt = Date.now();
    const task = await runTask(h);

    expect(taskOf(task.id).state).toBe('failed');
    expect(lastReason(task.id, 'task.state_changed', 'failed')).toBe('main_repo_modified');
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(subtaskOf(task.id, 'S2').state).toBe('cancelled');
    expect(runsOf(task.id, 'S2').map((r) => r.state)).toEqual(['cancelled']);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expectSlotsBalanced(h, task.id);
  });

  it('main_repo_modified failure event carries changedFiles', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: {
            prompts: [
              [
                { writeFile: { path: path.join(repo.path, 'src', 'a.ts'), content: 'x', via: 'direct' } },
                { result: { status: 'done', summary: 'wrote outside', changedFiles: [] } },
              ],
            ],
          },
        },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const failed = events(task.id, 'task.state_changed').find(
      (e) => (e.payload as { to: string }).to === 'failed',
    );
    expect(failed?.payload).toMatchObject({ reason: 'main_repo_modified', changedFiles: ['src/a.ts'] });
  });
});

describe('task controls mid-flight', () => {
  it('starts nothing new while the task is paused and carries on after the resume', async () => {
    const h = start({
      agents: { alpha: { scenario: sleepThenImplement(1500) } },
      plan: planOf(subtask('S1'), subtask('S2')),
      maxParallelRuns: 1,
    });
    const task = await newTask(h);
    await waitFor(() => runsOf(task.id).length === 1);
    await h.engine.taskService.transitionTask(task.id, 'paused', 'user pause');
    await h.engine.settled();

    // The run in flight finished and was committed; nothing else started and nothing was reviewed.
    expect(runsOf(task.id).map((r) => r.state)).toEqual(['succeeded']);
    const started = store.subtasks.listByTask(task.id).find((s) => s.state === 'in_review')!;
    expect(started.headCommit).toBeDefined();
    expect(
      store.subtasks
        .listByTask(task.id)
        .map((s) => s.state)
        .sort(),
    ).toEqual(['in_review', 'ready']);

    await h.engine.taskService.transitionTask(task.id, 'running', 'user resume');
    await h.engine.settled();
    expect(store.subtasks.listByTask(task.id).map((s) => s.state)).toEqual(['merged', 'merged']);
    expect(runsOf(task.id)).toHaveLength(2);
    expectSlotsBalanced(h, task.id);
  });

  it.each([
    ['after the cancelled run settled', true],
    ['before the cancelled run settled', false],
  ])('runs a subtask again whose run a budget pause cancelled, resumed %s', async (_label, settleFirst) => {
    // The first run hangs until the budget pause cancels it; the run after the resume implements at once.
    const scenario = {
      prompts: [
        [{ sleep: 30_000 }],
        [
          { writeFile: { path: 'src/{{subtaskKey}}.txt', content: '{{subtaskKey}} done\n', via: 'direct' } },
          { result: { status: 'done', summary: 'done', changedFiles: ['src'] } },
        ],
      ],
    };
    const h = start({ agents: { alpha: { scenario, stateful: true } }, plan: planOf(subtask('S1')) });
    const task = await newTask(h);
    await waitFor(() => runsOf(task.id).some((r) => r.state === 'running'));
    await h.engine.taskService.transitionTask(task.id, 'paused', 'budget_exceeded: usd', { metric: 'usd' });
    if (settleFirst) {
      await h.engine.settled();
      expect(subtaskOf(task.id, 'S1').state).toBe('ready');
    }
    await h.engine.taskService.transitionTask(task.id, 'running', 'resumed');
    await h.engine.settled();

    expect(runsOf(task.id).map((r) => r.state)).toEqual(['cancelled', 'succeeded']);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h, task.id);
  });

  it('cancels the runs in flight when the task is cancelled and starts nothing new', async () => {
    const h = start({
      agents: { alpha: { scenario: sleepThenImplement(20_000) } },
      plan: planOf(subtask('S1'), subtask('S2')),
      maxParallelRuns: 1,
    });
    const task = await newTask(h);
    await waitFor(() => runsOf(task.id).some((r) => r.state === 'running'));
    await h.engine.taskService.transitionTask(task.id, 'cancelled', 'user cancel');
    await h.engine.settled();

    expect(runsOf(task.id).map((r) => r.state)).toEqual(['cancelled']);
    expect(
      store.subtasks
        .listByTask(task.id)
        .map((s) => s.state)
        .sort(),
    ).toEqual(['cancelled', 'ready']);
    expectSlotsBalanced(h, task.id);
  });
});

describe('wiring', () => {
  it('publishes agent.health_changed through the store', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    await h.engine.registry.ensureHealth();
    h.health.set('alpha', false);
    await h.engine.registry.refreshHealth(['alpha']);
    const stored = store.events.since(0).filter((e) => e.type === 'agent.health_changed');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      taskId: null,
      payload: { agentId: 'alpha', health: { ready: false } },
    });
  });

  it('ticks the scheduler of running tasks when the config changes', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
      maxParallelRuns: 0,
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('running');
    expect(runsOf(task.id)).toHaveLength(0);

    h.reload((config) => ({ ...config, orchestration: { ...config.orchestration, maxParallelRuns: 1 } }));
    await h.engine.settled();
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
  });

  it('plans a task only once however often planning is asked for', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    const plan = vi.spyOn(h.engine.planner, 'plan');
    const task = await newTask(h);
    h.engine.startTask(task.id);
    h.engine.startTask(task.id);
    await h.engine.settled();
    expect(plan).toHaveBeenCalledOnce();
    expect(store.runs.listByTask(task.id).filter((r) => r.kind === 'plan')).toHaveLength(1);
  });
});

describe('fix-round findings', () => {
  it('fails the task when the planner run modified the main repo, before any plan is approved', async () => {
    const plan = planOf(subtask('S1'));
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan,
      planner: {
        prompts: [
          [
            {
              writeFile: { path: path.join(repo.path, 'planner-was-here.txt'), content: 'x', via: 'direct' },
            },
            { result: plan },
          ],
        ],
      },
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('failed');
    expect(lastReason(task.id, 'task.state_changed', 'failed')).toBe('main_repo_modified');
    expect(events(task.id, 'plan.approved')).toHaveLength(0);
    expect(runsOf(task.id)).toHaveLength(0);
  });

  it('takes a new baseline at plan approval and at resume, so user commits meanwhile are fine', async () => {
    const h = start({
      agents: { alpha: { scenario: sleepThenImplement(1500) } },
      plan: planOf(subtask('S1'), subtask('S2')),
      maxParallelRuns: 1,
    });
    const task = await newTask(h, 'step');
    await h.engine.settled();
    expect(taskOf(task.id).state).toBe('awaiting_plan_approval');
    repo.write('while-waiting.txt', 'user work');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'user commit while the plan waits']);
    await h.engine.taskService.approvePlan(task.id, 1);

    await waitFor(() => runsOf(task.id).length === 1);
    await h.engine.taskService.transitionTask(task.id, 'paused', 'user pause');
    await h.engine.settled();
    repo.write('while-paused.txt', 'more user work');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'user commit while paused']);
    await h.engine.taskService.transitionTask(task.id, 'running', 'user resume');
    await h.engine.settled();

    expect(taskOf(task.id).state).toBe('running');
    expect(store.subtasks.listByTask(task.id).map((s) => s.state)).toEqual(['merged', 'merged']);
  });

  it('marks an agent that cannot start as not ready and gives the subtask to another implementer', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, command: path.join(home, 'no-such-agent') },
        beta: { scenario: IMPLEMENT },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    expect(runsOf(task.id).map((r) => [r.agentId, r.state])).toEqual([
      ['alpha', 'failed'],
      ['beta', 'succeeded'],
    ]);
    expect(h.engine.registry.healthState('alpha')).toBe('unhealthy');
    expect(h.engine.registry.cachedHealth('alpha')?.detail).toBe('command_not_found');
    const changed = store.events.since(0).filter((e) => e.type === 'agent.health_changed');
    expect(changed.map((e) => e.payload)).toEqual([
      expect.objectContaining({ agentId: 'alpha', health: expect.objectContaining({ ready: false }) }),
    ]);
    expectSlotsBalanced(h, task.id);
  });

  it('a service message reassigns the subtask and marks agy unhealthy', async () => {
    const ban =
      '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal…';
    // The mock agent stands in for agy; the real command is never launched.
    const h = start({
      agents: {
        agy: { scenario: { prompts: [[{ say: ban }]] } },
        beta: { scenario: IMPLEMENT },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    expect(runsOf(task.id).map((r) => [r.agentId, r.state])).toEqual([
      ['agy', 'failed'],
      ['beta', 'succeeded'],
    ]);
    expect(runsOf(task.id)[0]?.stopReason).toBe(`service_message: ${ban}`);
    expect(h.engine.registry.healthState('agy')).toBe('unhealthy');
    expect(h.engine.registry.cachedHealth('agy')?.detail).toBe(`service_message: ${ban}`);
    expect(lastReason(task.id, 'subtask.state_changed', 'ready')).toBe(
      `agy unavailable (service_message: ${ban}); reassigning`,
    );
    expectSlotsBalanced(h, task.id);
  });

  it('blocks the subtask with no_agent when no implementer can start', async () => {
    const missing = path.join(home, 'no-such-agent');
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, command: missing },
        beta: { scenario: IMPLEMENT, command: missing },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'subtask.state_changed', 'blocked')).toBe('no_agent');
    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'beta']);
    expect(taskOf(task.id).state).toBe('running');
    expectSlotsBalanced(h, task.id);
  });

  it.each([
    [
      'the review engine',
      { reviewEngine: () => ({ review: () => Promise.reject(new Error('review exploded')) }) },
      'orchestrator_error: review exploded',
    ],
    [
      'the integrator',
      { integrator: () => ({ mergeSubtask: () => Promise.reject(new Error('merge exploded')) }) },
      'orchestrator_error: merge exploded',
    ],
  ])('fails the subtask instead of stranding it when %s throws', async (_name, stubs, reason) => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')), ...stubs });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toBe(reason);
    expectSlotsBalanced(h, task.id);
  });

  it('ends a rate-limit wait when the task is cancelled and starts no run afterwards', async () => {
    const limited = { prompts: [[{ error: { message: 'rate limit reached' } }]] };
    const h = start({
      agents: { alpha: { scenario: limited } },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [30_000],
    });
    const task = await newTask(h);
    await waitFor(() => h.sleeps.length === 1);
    const cancelledAt = Date.now();
    await h.engine.taskService.transitionTask(task.id, 'cancelled', 'user cancel');
    await h.engine.settled();
    expect(Date.now() - cancelledAt).toBeLessThan(5_000);
    expect(runsOf(task.id)).toHaveLength(1);
    expect(subtaskOf(task.id, 'S1').state).toBe('cancelled');
    expect(h.engine.registry.activeRuns('alpha')).toBe(0);
  });

  it('runs a fix round as a fix run in the same worktree with the review feedback in the task file', async () => {
    const ref: { engine?: Engine } = {};
    const requestChangesOnce = (m: EngineModules): ReviewEngine => {
      let reviews = 0;
      return {
        review: async (id) => {
          if (reviews++ > 0) {
            await m.taskService.transitionSubtask(id, 'approved', 'stub review: approve');
            return;
          }
          const sub = m.store.subtasks.get(id)!;
          const run = m.store.runs
            .listByTask(sub.taskId)
            .filter((r) => r.subtaskId === id)
            .at(-1)!;
          m.store.reviews.insert({
            id: newId(),
            subtaskId: id,
            runId: run.id,
            round: 0,
            verdict: 'request_changes',
            body: {
              verdict: 'request_changes',
              summary: 'Please add a header line.',
              issues: [{ severity: 'major', message: 'The file has no header.' }],
              acceptanceCheck: [],
            },
          });
          await m.taskService.transitionSubtask(id, 'changes_requested', 'stub review: changes');
          m.store.subtasks.update(id, { reviewRound: 1 });
          if (!m.registry.acquire(sub.assignedAgent!)) throw new Error('no slot for the fix run');
          await ref.engine!.startSubtask(id, sub.assignedAgent!);
        },
      };
    };
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
      reviewEngine: requestChangesOnce,
    });
    ref.engine = h.engine;
    const createWorktree = vi.spyOn(h.workspace, 'createWorktree');
    const task = await runTask(h);

    const s1 = subtaskOf(task.id, 'S1');
    expect(s1).toMatchObject({ state: 'merged', reviewRound: 1 });
    expect(runsOf(task.id).map((r) => [r.kind, r.state])).toEqual([
      ['implement', 'succeeded'],
      ['fix', 'succeeded'],
    ]);
    expect(createWorktree.mock.calls.filter(([input]) => input.key === 'S1')).toHaveLength(1);
    const taskFile = readFileSync(path.join(s1.worktreePath!, 'ORCHESTRA_TASK.md'), 'utf8');
    expect(taskFile).toContain('kind: fix');
    expect(taskFile).toContain('round: 1');
    expect(taskFile).toContain('Please add a header line.');
    expect(taskFile).toContain('The file has no header.');
    expect(promptOf(runsOf(task.id)[1]!.id)).toContain('You are fixing that subtask');
    expectSlotsBalanced(h, task.id);
  });
});

describe('fix-round 2 findings', () => {
  const lateAgent = () => path.join(home, process.platform === 'win32' ? 'late-agent.exe' : 'late-agent');

  it('recovers a subtask blocked by an agent that could not start once the agent is installed and retried', async () => {
    const command = lateAgent();
    const h = start({ agents: { alpha: { scenario: IMPLEMENT, command } }, plan: planOf(subtask('S1')) });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(h.engine.registry.healthState('alpha')).toBe('unhealthy');

    // "Install" the agent: the configured command now exists (no config change, so only a probe sees it).
    try {
      linkSync(process.execPath, command);
    } catch {
      copyFileSync(process.execPath, command);
    }
    await h.engine.taskService.transitionSubtask(subtaskOf(task.id, 'S1').id, 'ready', 'user retry');
    await h.engine.settled();

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'alpha' });
    expect(h.engine.registry.healthState('alpha')).toBe('healthy');
    expect(runsOf(task.id).map((r) => r.state)).toEqual(['failed', 'succeeded']);
    expectSlotsBalanced(h, task.id);
  });

  it('treats a transient startup failure as a crash on the same agent, not as an unavailable agent', async () => {
    // The mock exits before answering initialize: agent_exited, which may well pass next time.
    const h = start({
      agents: { alpha: { scenario: 'does-not-exist' }, beta: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'alpha']);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toMatch(/^agent_failed: /);
    expect(h.engine.registry.healthState('alpha')).toBe('healthy');
    expect(store.events.since(0).filter((e) => e.type === 'agent.health_changed')).toHaveLength(0);
    expectSlotsBalanced(h, task.id);
  });

  it('does not take a new baseline when planning is asked for a task past planning', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf(subtask('S1')),
      maxParallelRuns: 0,
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('running');
    repo.write('intruder.txt', 'x');
    h.engine.startTask(task.id);
    await h.engine.settled();
    expect(await h.engine.guardMainRepo(task.id)).toBe(false);
    expect(lastReason(task.id, 'task.state_changed', 'failed')).toBe('main_repo_modified');
  });

  it('fails the task when no main-repo baseline can be taken before planning', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    vi.spyOn(h.workspace, 'statusSnapshot').mockRejectedValueOnce(new Error('git status broke'));
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('failed');
    expect(lastReason(task.id, 'task.state_changed', 'failed')).toBe('main_repo_unchecked: git status broke');
    expect(store.runs.listByTask(task.id)).toHaveLength(0);
  });

  it('fails the subtask as workspace_dirty instead of retrying when the failed run cannot be saved', async () => {
    const h = start({
      agents: { alpha: { scenario: 'implement-crash-then-ok', stateful: true } },
      plan: planOf(subtask('S1')),
    });
    vi.spyOn(h.workspace, 'saveUncommitted').mockRejectedValueOnce(new Error('disk full'));
    const task = await runTask(h);
    expect(runsOf(task.id)).toHaveLength(1);
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    expect(lastReason(task.id, 'subtask.state_changed', 'failed')).toBe('workspace_dirty: disk full');
    expectSlotsBalanced(h, task.id);
  });

  it('reports the saved ref of a run whose worktree could not be reset', async () => {
    const h = start({
      agents: { alpha: { scenario: 'implement-crash-then-ok', stateful: true } },
      plan: planOf(subtask('S1')),
    });
    const saved = { ref: 'refs/orchestra/stash/x', commit: 'c0ffee' };
    vi.spyOn(h.workspace, 'saveUncommitted').mockRejectedValueOnce(
      new WorktreeResetError('wt', saved, new Error('clean refused')),
    );
    const task = await runTask(h);
    const failed = events(task.id, 'subtask.state_changed').find(
      (e) => (e.payload as { to: string }).to === 'failed',
    );
    expect(failed?.payload).toMatchObject({
      reason: expect.stringMatching(
        /^workspace_dirty: saved refs\/orchestra\/stash\/x but could not reset wt/,
      ),
      savedChanges: [{ runId: runsOf(task.id)[0]!.id, ...saved }],
    });
  });
});

describe('model selection', () => {
  /** implement-per-subtask, offering `models` to the session. */
  const implementOn = (models: string[]) => ({
    ...(JSON.parse(readFileSync(scenarioPath(IMPLEMENT), 'utf8')) as object),
    models,
  });
  const rateLimited = [{ error: { message: 'rate limit exceeded (HTTP 429), retry later' } }];
  const doneSteps = [
    { writeFile: { path: 'src/{{subtaskKey}}.txt', content: '{{subtaskKey}} done\n', via: 'direct' } },
    { result: { status: 'done', summary: 'done', changedFiles: ['src'] } },
  ];
  const tiers = {
    'ds/fast': { tier: 'fast', provider: 'deepseek' },
    'gemini/balanced': { tier: 'balanced', provider: 'google' },
    'cx/quality': { tier: 'quality', provider: 'openai' },
  } as const;
  const startedOf = (taskId: string, runId: string) =>
    events(taskId, 'run.started').find((e) => e.runId === runId)?.payload as Record<string, unknown>;

  it('implement run gets the auto model for complexity high (quality) on an agent with modelTiers', async () => {
    const h = start({
      agents: { alpha: { scenario: implementOn(Object.keys(tiers)), modelTiers: tiers } },
      plan: planOf(subtask('S1', [], { complexity: 'high' })),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    const [run] = runsOf(task.id);
    expect(run).toMatchObject({ kind: 'implement', modelRequested: 'cx/quality', modelSource: 'auto' });
    expect(run?.model).toBe('cx/quality');
    expect(startedOf(task.id, run!.id)).toMatchObject({ model: 'cx/quality', modelSource: 'auto' });
  });

  it('rate-limited soft model → cooled down, next run on another model with fallbackFrom; RetryCounters untouched', async () => {
    const balanced = {
      'gemini/a': { tier: 'balanced', provider: 'google' },
      'ds/b': { tier: 'balanced', provider: 'deepseek' },
    } as const;
    const h = start({
      agents: {
        alpha: {
          scenario: { models: Object.keys(balanced), prompts: [[...rateLimited], [...doneSteps]] },
          stateful: true,
          modelTiers: balanced,
        },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    const [first, second] = runsOf(task.id);
    expect(runsOf(task.id)).toHaveLength(2);
    expect(first).toMatchObject({ state: 'failed', modelRequested: 'gemini/a', modelSource: 'auto' });
    expect(second).toMatchObject({ state: 'succeeded', modelRequested: 'ds/b', modelSource: 'auto' });
    expect(startedOf(task.id, first!.id)).not.toHaveProperty('fallbackFrom');
    expect(startedOf(task.id, second!.id)).toMatchObject({ fallbackFrom: first!.id });
    expect(h.engine.selector.cooldownUntil('alpha', 'gemini/a')).toBeGreaterThan(Date.now());
    // No rate-limit wait: the switch is not a retry, and the retry counters stay at zero.
    expect(h.sleeps).toEqual([]);
    expectSlotsBalanced(h, task.id);
  });

  it('three switches exhausted → existing reassign path; new agent gets a fresh selection but the counter stays exhausted', async () => {
    const four = Object.fromEntries(
      ['m1', 'm2', 'm3', 'm4'].map((m) => [`p/${m}`, { tier: 'balanced', provider: 'p' }]),
    ) as Record<string, { tier: ModelTier; provider: string }>;
    const h = start({
      agents: {
        alpha: {
          scenario: { models: Object.keys(four), prompts: [[...rateLimited]] },
          modelTiers: four,
        },
        beta: {
          scenario: implementOn(['q/beta']),
          modelTiers: { 'q/beta': { tier: 'balanced', provider: 'q' } },
        },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1, 2, 3],
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    const runs = runsOf(task.id);
    const alpha = runs.filter((r) => r.agentId === 'alpha');
    // Three switches (four models), then the existing flow: three waits and retries on the same agent. All
    // four models are cooling down by then, so the retries use the agent's own default.
    expect(alpha.map((r) => r.modelRequested)).toEqual([
      'p/m1',
      'p/m2',
      'p/m3',
      'p/m4',
      undefined,
      undefined,
      undefined,
    ]);
    expect(h.sleeps).toEqual([1, 2, 3]);
    expect(alpha.slice(1, 4).map((r) => startedOf(task.id, r.id)?.fallbackFrom)).toEqual([
      alpha[0]!.id,
      alpha[1]!.id,
      alpha[2]!.id,
    ]);
    expect(startedOf(task.id, alpha[4]!.id)).not.toHaveProperty('fallbackFrom');
    expect(runs.at(-1)).toMatchObject({
      agentId: 'beta',
      modelRequested: 'q/beta',
      modelSource: 'auto',
      state: 'succeeded',
    });
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'implement' } as const;
    expect(h.engine.selector.canSwitch(key)).toBe(false);
    expectSlotsBalanced(h, task.id);
  });

  it('soft model that cannot be set, switches spent → wait 30/60/120 s on the agent, then reassign', async () => {
    const four = Object.fromEntries(
      ['m1', 'm2', 'm3', 'm4'].map((m) => [`p/${m}`, { tier: 'balanced', provider: 'p' }]),
    ) as Record<string, { tier: ModelTier; provider: string }>;
    const h = start({
      agents: {
        alpha: {
          // Setting any model fails; a run without a model gets as far as the (rate-limited) prompt.
          scenario: { models: Object.keys(four), failModels: Object.keys(four), prompts: [[...rateLimited]] },
          modelTiers: four,
        },
        beta: { scenario: IMPLEMENT },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1, 2, 3],
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', assignedAgent: 'beta' });
    const alpha = runsOf(task.id).filter((r) => r.agentId === 'alpha');
    expect(alpha.map((r) => r.modelRequested)).toEqual([
      'p/m1',
      'p/m2',
      'p/m3',
      'p/m4',
      undefined,
      undefined,
      undefined,
    ]);
    // The fourth model failure had no switch left: it started the waits instead of blocking the subtask.
    expect(h.sleeps).toEqual([1, 2, 3]);
    expect(runsOf(task.id).at(-1)).toMatchObject({ agentId: 'beta', state: 'succeeded' });
    expectSlotsBalanced(h, task.id);
  });

  it('pinned model that is rate limited: waits, never switches or reassigns, ends blocked model_unavailable', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: { models: ['cx/pin', 'cx/other'], prompts: [[...rateLimited]] },
          modelTiers: {
            'cx/pin': { tier: 'balanced', provider: 'openai' },
            'cx/other': { tier: 'balanced', provider: 'openai' },
          },
        },
        beta: { scenario: IMPLEMENT },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1, 2, 3],
    });
    const task = await newTask(h, 'step');
    await h.engine.settled();
    store.tasks.update(task.id, { models: { implement: { model: 'cx/pin' } } });
    await h.engine.taskService.approvePlan(task.id, 1);
    await h.engine.settled();

    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'subtask.state_changed', 'blocked')).toBe('model_unavailable');
    // Every retry kept the pinned model although its pair was cooling down from the first failure.
    expect(runsOf(task.id).map((r) => [r.agentId, r.modelRequested, r.modelSource])).toEqual([
      ['alpha', 'cx/pin', 'task'],
      ['alpha', 'cx/pin', 'task'],
      ['alpha', 'cx/pin', 'task'],
      ['alpha', 'cx/pin', 'task'],
    ]);
    expect(h.sleeps).toEqual([1, 2, 3]);
    // A failure that does not switch cools the pair down all the same.
    expect(h.engine.selector.cooldownUntil('alpha', 'cx/pin')).toBeGreaterThan(Date.now());
    expect(h.engine.selector.cooldownUntil('alpha', 'cx/other')).toBeUndefined();
    expectSlotsBalanced(h, task.id);
  });

  it('pinned implement model fails to set → subtask blocked model_unavailable', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: { ...implementOn(['cx/bad', 'cx/ok']), failModels: ['cx/bad'] },
          modelTiers: {
            'cx/bad': { tier: 'balanced', provider: 'openai' },
            'cx/ok': { tier: 'balanced', provider: 'openai' },
          },
        },
      },
      plan: planOf(subtask('S1')),
    });
    const task = await newTask(h, 'step');
    await h.engine.settled();
    store.tasks.update(task.id, { models: { implement: { model: 'cx/bad' } } });
    await h.engine.taskService.approvePlan(task.id, 1);
    await h.engine.settled();

    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'subtask.state_changed', 'blocked')).toBe('model_unavailable');
    expect(runsOf(task.id)).toHaveLength(1);
    expect(runsOf(task.id)[0]).toMatchObject({
      state: 'failed',
      modelRequested: 'cx/bad',
      modelSource: 'task',
    });
    expectSlotsBalanced(h, task.id);
  });

  it('fix keeps the previous model; review_round 2 escalates one tier', async () => {
    const ref: { engine?: Engine } = {};
    const requestChangesTwice = (m: EngineModules): ReviewEngine => {
      let reviews = 0;
      return {
        review: async (id) => {
          if (reviews >= 2) {
            await m.taskService.transitionSubtask(id, 'approved', 'stub review: approve');
            return;
          }
          const sub = m.store.subtasks.get(id)!;
          const run = m.store.runs
            .listByTask(sub.taskId)
            .filter((r) => r.subtaskId === id)
            .at(-1)!;
          m.store.reviews.insert({
            id: newId(),
            subtaskId: id,
            runId: run.id,
            round: reviews,
            verdict: 'request_changes',
            body: {
              verdict: 'request_changes',
              summary: 'Please add a header line.',
              issues: [{ severity: 'major', message: 'The file has no header.' }],
              acceptanceCheck: [],
            },
          });
          await m.taskService.transitionSubtask(id, 'changes_requested', 'stub review: changes');
          m.store.subtasks.update(id, { reviewRound: ++reviews });
          if (!m.registry.acquire(sub.assignedAgent!)) throw new Error('no slot for the fix run');
          await ref.engine!.startSubtask(id, sub.assignedAgent!);
        },
      };
    };
    const h = start({
      agents: { alpha: { scenario: implementOn(Object.keys(tiers)), modelTiers: tiers } },
      plan: planOf(subtask('S1', [], { complexity: 'low' })),
      reviewEngine: requestChangesTwice,
    });
    ref.engine = h.engine;
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', reviewRound: 2 });
    expect(runsOf(task.id).map((r) => [r.kind, r.modelRequested, r.modelSource])).toEqual([
      ['implement', 'ds/fast', 'auto'],
      ['fix', 'ds/fast', 'auto'],
      ['fix', 'gemini/balanced', 'auto'],
    ]);
    expectSlotsBalanced(h, task.id);
  });

  it('task.create with pins probes unknown agent health first', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
      },
      plan: planOf(subtask('S1')),
      probe: async () => ({
        ready: true,
        installed: true,
        authenticated: 'unknown',
        detail: 'ok',
        models: ['custom/model-x'],
      }),
    });
    const task = await h.engine.taskService.createTask({
      title: 'Pin test',
      description: 'Pin to model reported only in health',
      mode: 'step',
      models: { implement: { model: 'custom/model-x' } },
    });
    expect(task.models?.implement).toEqual({ agent: 'alpha', model: 'custom/model-x' });
  });

  it('does not switch back to null/default when agent only has model X and X fails model_failed', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: {
            models: ['X'],
            failModels: ['X'],
            prompts: [[{ error: { message: '429 rate limit' } }]],
          },
          model: 'X',
        },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1, 2],
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
    const alphaRuns = runsOf(task.id).filter((r) => r.agentId === 'alpha');
    expect(alphaRuns.map((r) => r.modelRequested)).toEqual(['X', undefined, undefined]);
    expect(alphaRuns.some((r) => startedOf(task.id, r.id)?.fallbackFrom !== undefined)).toBe(false);
    expect(h.sleeps).toEqual([1, 2]);
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'implement' } as const;
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(false);
  });

  it('switches X -> Y then waits/gives up without switching as fallback when Y also fails', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: { models: ['X', 'Y'], failModels: ['X', 'Y'], prompts: [[...doneSteps]] },
          model: 'X',
          modelTiers: {
            X: { tier: 'balanced', provider: 'p' },
            Y: { tier: 'balanced', provider: 'q' },
          },
        },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1],
    });
    const task = await runTask(h);

    const alphaRuns = runsOf(task.id).filter((r) => r.agentId === 'alpha');
    // X fails -> switch to Y; Y fails (no target left) -> waitThenGiveUp retry runs on default (undefined), without fallbackFrom
    expect(alphaRuns.map((r) => r.modelRequested)).toEqual(['X', 'Y', undefined]);
    expect(startedOf(task.id, alphaRuns[1]!.id)).toMatchObject({ fallbackFrom: alphaRuns[0]!.id });
    expect(startedOf(task.id, alphaRuns[2]!.id)).not.toHaveProperty('fallbackFrom');
    expect(h.sleeps).toEqual([1]);
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'implement' } as const;
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(false);
  });

  it('cooling X on entry runs null once: does not switch if only X, switches to Y if Y exists', async () => {
    const hNoY = start({
      agents: {
        alpha: {
          scenario: { models: ['X'], prompts: [[{ error: { message: '429 rate limit' } }]] },
          model: 'X',
        },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1],
    });
    hNoY.engine.selector.coolDown('alpha', 'X');
    const tNoY = await runTask(hNoY);
    const runsNoY = runsOf(tNoY.id).filter((r) => r.agentId === 'alpha');
    expect(runsNoY.map((r) => r.modelRequested)).toEqual([undefined, undefined]);
    expect(runsNoY.some((r) => startedOf(tNoY.id, r.id)?.fallbackFrom !== undefined)).toBe(false);

    let offset = 0;
    const clock: Clock = { ...systemClock, now: () => Date.now() + offset };
    const hWithY = start({
      agents: {
        alpha: {
          scenario: {
            models: ['X', 'Y'],
            prompts: [[{ error: { message: '429 rate limit' } }], [...doneSteps]],
          },
          stateful: true,
          model: 'X',
          modelTiers: {
            X: { tier: 'balanced', provider: 'p' },
            Y: { tier: 'balanced', provider: 'q' },
          },
        },
      },
      plan: planOf(subtask('S1')),
      rateLimitDelaysMs: [1],
      clock,
    });
    hWithY.engine.selector.coolDown('alpha', 'X');
    hWithY.engine.selector.coolDown('alpha', 'Y');
    hWithY.bus.on('run.started', (e) => {
      if (e.runId && store.runs.get(e.runId)?.kind === 'implement') {
        offset = 1_000_000;
      }
    });
    const tWithY = await runTask(hWithY);
    expect(subtaskOf(tWithY.id, 'S1').state).toBe('merged');
    const runsWithY = runsOf(tWithY.id).filter((r) => r.agentId === 'alpha');
    expect(runsWithY.map((r) => [r.modelRequested, r.state])).toEqual([
      [undefined, 'failed'],
      ['Y', 'succeeded'],
    ]);
    expect(startedOf(tWithY.id, runsWithY[1]!.id)).toMatchObject({ fallbackFrom: runsWithY[0]!.id });
    expect(hWithY.sleeps).toEqual([]);
    const keyY = { taskId: tWithY.id, subtaskId: subtaskOf(tWithY.id, 'S1').id, kind: 'implement' } as const;
    expect(hWithY.engine.selector.consumeSwitch(keyY)).toBe(true);
    expect(hWithY.engine.selector.consumeSwitch(keyY)).toBe(true);
    expect(hWithY.engine.selector.consumeSwitch(keyY)).toBe(false);
  });
});

describe('continue a failed task (P4.4)', () => {
  /** Its first run writes into the main repo (the task fails); the run after the continue implements. */
  const outsideThenImplement = () => ({
    prompts: [
      [
        { writeFile: { path: path.join(repo.path, 'intruder.txt'), content: 'x', via: 'direct' } },
        { result: { status: 'done', summary: 'wrote outside', changedFiles: [] } },
      ],
      [
        { writeFile: { path: 'src/{{subtaskKey}}.txt', content: '{{subtaskKey}} done\n', via: 'direct' } },
        { result: { status: 'done', summary: 'done', changedFiles: ['src'] } },
      ],
    ],
  });
  const startFailing = () =>
    start({ agents: { alpha: { scenario: outsideThenImplement(), stateful: true } }, plan: planOf(subtask('S1')) });

  const continueEvent = (taskId: string) =>
    events(taskId, 'task.state_changed').find((e) => (e.payload as { from: string }).from === 'failed');

  async function failedTask(h: Harness, budget?: { maxUsd: number }): Promise<TaskRecord> {
    const task = await h.engine.taskService.createTask({
      title: 'Engine test',
      description: 'Do the subtasks',
      mode: 'auto',
      ...(budget ? { budget } : {}),
    });
    await h.engine.settled();
    expect(taskOf(task.id).state).toBe('failed');
    expect(lastReason(task.id, 'task.state_changed', 'failed')).toBe('main_repo_modified');
    return task;
  }

  it('continue after main_repo_modified needs confirmMainRepo', async () => {
    const h = startFailing();
    const task = await failedTask(h);

    await expect(h.engine.continueTask(task.id)).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: 'confirm_main_repo',
      data: { changedFiles: ['intruder.txt'] },
    });
    expect(taskOf(task.id).state).toBe('failed');

    await h.engine.continueTask(task.id, {
      confirmMainRepo: true,
      client: { clientKind: 'ide', clientName: 'test' },
    });
    await h.engine.settled();
    expect(continueEvent(task.id)?.payload).toMatchObject({
      to: 'running',
      reason: 'user continue',
      failedReason: 'main_repo_modified',
      clientName: 'test',
    });
    expect(taskOf(task.id).state).toBe('running');
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(runsOf(task.id).map((r) => r.state)).toEqual(['succeeded', 'succeeded']);
  });

  it('continue without a known changed-file list asks for confirmation with changedFilesUnknown', async () => {
    const h = startFailing();
    vi.spyOn(h.workspace, 'changedSince').mockRejectedValue(new Error('git broke'));
    const task = await failedTask(h);

    const failed = events(task.id, 'task.state_changed').find((e) => (e.payload as { to: string }).to === 'failed');
    expect(failed?.payload).not.toHaveProperty('changedFiles');
    await expect(h.engine.continueTask(task.id)).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: 'confirm_main_repo',
      data: { changedFiles: [], changedFilesUnknown: true },
    });
  });

  it('continue refuses a new plan pin that names another agent than the new planner', async () => {
    const h = startFailing();
    const task = await failedTask(h);
    await expect(
      h.engine.continueTask(task.id, {
        plannerAgent: 'alpha',
        models: { plan: { agent: 'planner', model: 'm1' } },
        confirmMainRepo: true,
      }),
    ).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      data: { pinAgent: 'planner', plannerAgent: 'alpha' },
    });
    expect(taskOf(task.id)).toMatchObject({ state: 'failed' });
    expect(taskOf(task.id).plannerAgent).toBeUndefined();
  });

  it('continue refuses a plannerAgent that is unknown or lacks the planner role, changing nothing', async () => {
    const h = startFailing();
    const task = await failedTask(h);
    for (const agentId of ['alpha', 'ghost']) {
      await expect(
        h.engine.continueTask(task.id, { plannerAgent: agentId, confirmMainRepo: true }),
      ).rejects.toMatchObject({
        code: ErrorCodes.InvalidParams,
        data: { agentId, role: 'planner' },
      });
    }
    expect(taskOf(task.id)).toMatchObject({ state: 'failed' });
    expect(taskOf(task.id).plannerAgent).toBeUndefined();
  });

  it('continue refuses a wrong clearModels before anything else is checked or changed', async () => {
    const h = startFailing();
    const task = await failedTask(h);
    await expect(h.engine.continueTask(task.id, { clearModels: ['bogus'] as never })).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      data: { kinds: ['bogus'] },
    });
    expect(taskOf(task.id).state).toBe('failed');
  });

  it('continue refuses missing branches', async () => {
    const h = startFailing();
    const task = await failedTask(h);
    const s1 = subtaskOf(task.id, 'S1');
    repo.git(['branch', '-D', s1.branch!]);
    repo.git(['branch', '-D', task.integrationBranch]);

    await expect(h.engine.continueTask(task.id, { confirmMainRepo: true })).rejects.toMatchObject({
      code: ErrorCodes.InvalidState,
      message: 'missing_branches',
      data: { branches: [task.integrationBranch, s1.branch] },
    });
    expect(taskOf(task.id).state).toBe('failed');
    expect(subtaskOf(task.id, 'S1').state).toBe('failed');
  });

  it('continue refuses an exceeded budget without a raise', async () => {
    const h = startFailing();
    const task = await failedTask(h, { maxUsd: 1 });
    store.runs.update(runsOf(task.id)[0]!.id, { costUsd: 2 });

    await expect(h.engine.continueTask(task.id, { confirmMainRepo: true })).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: 'budget_exceeded',
      data: { metric: 'usd', current: 2, limit: 1 },
    });
    expect(taskOf(task.id).state).toBe('failed');
  });

  it('continue accepts an exceeded budget with a raised maxUsd', async () => {
    const h = startFailing();
    const task = await failedTask(h, { maxUsd: 1 });
    store.runs.update(runsOf(task.id)[0]!.id, { costUsd: 2 });

    await h.engine.continueTask(task.id, { confirmMainRepo: true, budget: { maxUsd: 5 } });
    await h.engine.settled();
    expect(taskOf(task.id).budget).toEqual({ maxUsd: 5 });
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
  });

  it('continue from planning clears the plan worktree and plans with the new planner', async () => {
    const plan = planOf(subtask('S1'));
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan,
      planner: {
        prompts: [
          [
            { writeFile: { path: path.join(repo.path, 'planner-was-here.txt'), content: 'x', via: 'direct' } },
            { result: plan },
          ],
        ],
      },
      planners: { 'mock-codex': { prompts: [[{ result: plan }]] } },
    });
    const task = await runTask(h);
    expect(taskOf(task.id)).toMatchObject({ state: 'failed', failedFrom: 'planning' });
    // What a crash in the middle of planning leaves behind: the plan worktree on its own branch.
    const planBranch = `orchestra/${task.id}-plan`;
    const planWorktree = await h.workspace.createWorktree({
      taskId: task.id,
      key: 'plan',
      branch: planBranch,
      startPoint: task.baseCommit,
    });
    const leftover: { branch: string; worktree: boolean }[] = [];
    const createWorktree = h.workspace.createWorktree.bind(h.workspace);
    vi.spyOn(h.workspace, 'createWorktree').mockImplementation(async (input) => {
      if (input.key === 'plan') {
        leftover.push({ branch: repo.git(['branch', '--list', planBranch]), worktree: existsSync(planWorktree) });
      }
      return createWorktree(input);
    });

    await h.engine.continueTask(task.id, { plannerAgent: 'mock-codex', confirmMainRepo: true });
    await h.engine.settled();

    expect(leftover).toEqual([{ branch: '', worktree: false }]);
    expect(continueEvent(task.id)?.payload).toMatchObject({ to: 'planning', reason: 'user continue' });
    const planRuns = store.runs.listByTask(task.id).filter((r) => r.kind === 'plan');
    expect(planRuns.map((r) => r.agentId)).toEqual(['planner', 'mock-codex']);
    expect(taskOf(task.id)).toMatchObject({ state: 'running', plannerAgent: 'mock-codex' });
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
  });

  it('continue from draft takes a new baseline and plans the task', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    const snapshot = vi.spyOn(h.workspace, 'statusSnapshot').mockRejectedValueOnce(new Error('git status broke'));
    const task = await runTask(h);
    expect(taskOf(task.id)).toMatchObject({ state: 'failed', failedFrom: 'draft' });
    expect(store.runs.listByTask(task.id)).toHaveLength(0);
    const baselines = snapshot.mock.calls.length;

    await h.engine.continueTask(task.id);
    await h.engine.settled();

    expect(continueEvent(task.id)?.payload).toMatchObject({
      to: 'draft',
      reason: 'user continue',
      failedReason: 'main_repo_unchecked: git status broke',
    });
    expect(snapshot.mock.calls.length).toBeGreaterThan(baselines);
    expect(store.runs.listByTask(task.id).map((r) => r.kind)).toEqual(['plan', 'implement']);
    expect(taskOf(task.id).state).toBe('running');
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
  });

  it('continue into awaiting_plan_approval only changes the state', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    const task = await newTask(h, 'step');
    await h.engine.settled();
    expect(taskOf(task.id).state).toBe('awaiting_plan_approval');
    await h.engine.taskService.transitionTask(task.id, 'failed', 'orchestrator_error: boom');
    await h.engine.settled();
    expect(taskOf(task.id)).toMatchObject({ state: 'failed', failedFrom: 'awaiting_plan_approval' });

    await h.engine.continueTask(task.id);
    await h.engine.settled();

    expect(continueEvent(task.id)?.payload).toMatchObject({ to: 'awaiting_plan_approval', reason: 'user continue' });
    expect(taskOf(task.id).state).toBe('awaiting_plan_approval');
    // Not planned again, nothing started.
    expect(store.runs.listByTask(task.id).map((r) => r.kind)).toEqual(['plan']);

    // The user approves the plan as before and the task runs.
    await h.engine.taskService.approvePlan(task.id, 1);
    await h.engine.settled();
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
  });

  it('continue after a core restart reads changedFiles from the failure event', async () => {
    const first = startFailing();
    const task = await failedTask(first);
    first.engine.dispose();

    // A fresh Engine over the same store holds no main-repo baseline of the task.
    const h = startFailing();
    await expect(h.engine.continueTask(task.id)).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: 'confirm_main_repo',
      data: { changedFiles: ['intruder.txt'] },
    });
  });
});

describe('retry and reassign need an implementer (P5.4)', () => {
  const addAgents = (h: Harness) =>
    h.reload((config) => ({
      ...config,
      agents: {
        ...config.agents,
        rev: { ...mockAgent('rev', { scenario: IMPLEMENT }, ['reviewer']), transport: 'acp' as const },
        beta: mockAgent('beta', { scenario: IMPLEMENT }, ['implementer']),
      },
    }));

  async function failedSubtask(h: Harness): Promise<{ taskId: string; subtaskId: string; worktree: string }> {
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');
    // A user's retry of a failed subtask: back to a task still running with a failed subtask.
    store.tasks.update(task.id, { state: 'running' });
    store.subtasks.update(s1.id, { state: 'failed' });
    return { taskId: task.id, subtaskId: s1.id, worktree: h.workspace.worktreePath(task.id, 'S1') };
  }

  it('refuses a reviewer-only or unknown agent with InvalidParams, before touching the worktree', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    addAgents(h);
    const { subtaskId, worktree } = await failedSubtask(h);
    const leftover = path.join(worktree, 'leftover.txt');
    writeFileSync(leftover, 'dirty');

    for (const agentId of ['rev', 'nobody']) {
      await expect(h.engine.retrySubtask(subtaskId, agentId)).rejects.toMatchObject({
        code: ErrorCodes.InvalidParams,
        data: { agentId, role: 'implementer' },
      });
    }
    expect(existsSync(leftover)).toBe(true);
    expect(store.subtasks.get(subtaskId)).toMatchObject({ state: 'failed', assignedAgent: 'alpha' });

    store.subtasks.update(subtaskId, { state: 'blocked' });
    for (const agentId of ['rev', 'nobody']) {
      await expect(h.engine.reassignSubtask(subtaskId, agentId)).rejects.toMatchObject({
        code: ErrorCodes.InvalidParams,
        data: { agentId, role: 'implementer' },
      });
    }
    expect(existsSync(leftover)).toBe(true);
    expect(store.subtasks.get(subtaskId)).toMatchObject({ state: 'blocked', assignedAgent: 'alpha' });
  });

  it('still retries and reassigns to an implementer', async () => {
    const h = start({ agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf(subtask('S1')) });
    addAgents(h);
    const { subtaskId } = await failedSubtask(h);

    await h.engine.retrySubtask(subtaskId, 'beta');
    expect(store.subtasks.get(subtaskId)?.assignedAgent).toBe('beta');
    await h.engine.settled();

    store.subtasks.update(subtaskId, { state: 'blocked' });
    await h.engine.reassignSubtask(subtaskId, 'alpha');
    expect(store.subtasks.get(subtaskId)?.assignedAgent).toBe('alpha');
    await h.engine.settled();
  });
});
