import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { ConfigV1, CoreEvent, TaskRecord } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { AgentRegistry } from '../agents/registry.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { createTranscriptWriter, readTranscript } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { buildTaskFile } from './context-builder.ts';
import type { BuildTaskFileInput } from './context-builder.ts';
import { ModelSelector } from './model-selector.ts';
import { MAX_PLAN_ATTEMPTS, Planner } from './planner.ts';
import { RunManager } from './run-manager.ts';
import { TaskService } from './task-service.ts';
import type { CreateTaskInput } from './task-service.ts';

// Every attempt spawns the mock agent (a real Node process).
vi.setConfig({ testTimeout: 30_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let workspace: WorkspaceManager;
let service: TaskService;
let emitted: CoreEvent[];

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-planner-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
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

type Harness = {
  planner: Planner;
  rounds: number[];
  inputs: BuildTaskFileInput[];
  start: ReturnType<typeof vi.fn>;
};

/** A planner wired to the mock agent; `scenario` is a mock-agent scenario name or an inline scenario. */
function harness(
  scenario: string | object,
  config: ConfigV1 = withPlanner('mock'),
  selector?: ModelSelector,
  agentConfigPatch?: Record<string, unknown>,
): Harness {
  const file =
    typeof scenario === 'string' ? scenarioPath(scenario) : path.join(home, `scenario-${Date.now()}.json`);
  if (typeof scenario !== 'string') writeFileSync(file, JSON.stringify(scenario));
  const registry = new AgentRegistry([
    {
      id: 'mock',
      transport: 'acp',
      command: process.execPath,
      args: [MOCK_AGENT_MAIN],
      // One process per run: the state file makes `prompts[n]` the n-th run.
      env: { ORCHESTRA_MOCK_SCENARIO: file, ORCHESTRA_MOCK_STATE_FILE: path.join(home, 'mock-state') },
      roles: ['planner'],
      maxConcurrent: 1,
      ...agentConfigPatch,
    },
  ]);
  const bus = createEventBus();
  const logger = createTestLogger();
  const runManager = new RunManager({
    store,
    registry: registry.adapters(),
    broker: createPermissionBroker({
      store,
      publisher: createEventPublisher(store, bus),
      clock: systemClock,
      asker: async () => 'deny',
      logger,
    }),
    transcripts: (runId) => createTranscriptWriter(repo.path, runId),
    bus,
    logger,
    clock: systemClock,
  });
  const rounds: number[] = [];
  const inputs: BuildTaskFileInput[] = [];
  const start = vi.spyOn(runManager, 'start');
  const planner = new Planner({
    taskService: service,
    runManager,
    workspace,
    contextBuilder: {
      buildTaskFile: (input) => {
        rounds.push(input.round);
        inputs.push(input);
        return buildTaskFile(input);
      },
    },
    registry,
    config,
    selector,
    logger,
  });
  return { planner, rounds, inputs, start };
}

const withPlanner = (planner: string): ConfigV1 => ({ ...DEFAULT_CONFIG, roles: { planner } });

const newTask = (over: Partial<CreateTaskInput> = {}): Promise<TaskRecord> =>
  service.createTask({ title: 'Add greeting', description: 'Add a greeting', mode: 'step', ...over });

const eventsOf = (taskId: string, type: string) =>
  store.events.since(0, taskId).filter((e) => e.type === type);

const runs = (taskId: string) => store.runs.listByTask(taskId);

const promptOf = (runId: string): string => {
  const sent = readTranscript(repo.path, runId).find((r) => r.dir === 'in');
  return (sent?.data as { text: string }).text;
};

function planArtifactsGone(task: TaskRecord): void {
  expect(existsSync(path.join(repoDataDir(repo.path), 'worktrees', task.id, 'plan'))).toBe(false);
  expect(repo.git(['branch', '--list', `orchestra/${task.id}-plan`])).toBe('');
  expect(repo.git(['worktree', 'list', '--porcelain'])).not.toContain(`${task.id}/plan`);
}

describe('Planner', () => {
  it('saves a valid plan, awaits approval and records overlap warnings in plan.proposed', async () => {
    const { planner, start } = harness('plan-overlap');
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('awaiting_plan_approval');
    const detail = service.getTask(task.id);
    expect(detail.plans).toHaveLength(1);
    expect(detail.plans[0]).toMatchObject({ version: 1, status: 'proposed', authorAgent: 'mock' });
    expect(detail.plans[0]?.body.subtasks.map((s) => s.key)).toEqual(['S1', 'S2', 'S3']);
    expect(eventsOf(task.id, 'plan.proposed').map((e) => e.payload)).toEqual([
      {
        planId: detail.plans[0]?.id,
        version: 1,
        authorAgent: 'mock',
        warnings: {
          overlaps: [{ a: 'S1', b: 'S2', paths: ['src/lib/**', 'src/lib/helper.ts'] }],
          models: [],
          briefs: [],
        },
      },
    ]);
    expect(eventsOf(task.id, 'task.state_changed').map((e) => [(e.payload as { to: string }).to])).toEqual([
      ['planning'],
      ['awaiting_plan_approval'],
    ]);

    expect(start).toHaveBeenCalledOnce();
    expect(runs(task.id)).toMatchObject([{ kind: 'plan', agentId: 'mock', state: 'succeeded' }]);
    expect(eventsOf(task.id, 'run.started')[0]?.payload).toMatchObject({ kind: 'plan', mode: 'read_only' });
    expect(promptOf(runs(task.id)[0]?.id as string)).not.toContain('does not conform');
    planArtifactsGone(task);
  });

  it('plans in a worktree at the base commit on the throwaway -plan branch', async () => {
    const { planner, start } = harness('plan-ok');
    const task = await newTask();
    repo.write('later.txt', 'x');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'after the task was created']);
    const createWorktree = vi.spyOn(workspace, 'createWorktree');

    await planner.plan(task.id);

    expect(repo.git(['rev-parse', 'HEAD'])).not.toBe(task.baseCommit);
    expect(createWorktree).toHaveBeenCalledWith({
      taskId: task.id,
      key: 'plan',
      branch: `orchestra/${task.id}-plan`,
      startPoint: task.baseCommit,
    });
    const cwd = (start.mock.calls[0]?.[0] as { cwd: string }).cwd;
    expect(cwd).toBe(await createWorktree.mock.results[0]?.value);
  });

  it('re-requests a plan that fails the schema twice and succeeds on the third attempt', async () => {
    const { planner, rounds } = harness('plan-bad-schema-then-ok');
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('awaiting_plan_approval');
    expect(rounds).toEqual([0, 1, 2]);
    const [first, second, third] = runs(task.id);
    expect(runs(task.id)).toHaveLength(3);
    expect(promptOf(first?.id as string)).not.toContain('does not conform');
    for (const run of [second, third]) {
      expect(promptOf(run?.id as string)).toContain('Your result does not conform to orchestra/plan.v1');
    }
    expect(service.getTask(task.id).plans).toHaveLength(1);
    planArtifactsGone(task);
  });

  it('fails the task after three cyclic plans, naming the cycle', async () => {
    const { planner, rounds } = harness('plan-cyclic');
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('failed');
    expect(runs(task.id)).toHaveLength(MAX_PLAN_ATTEMPTS);
    expect(rounds).toEqual([0, 1, 2]);
    const failed = eventsOf(task.id, 'task.state_changed').at(-1)?.payload as { to: string; reason: string };
    expect(failed.to).toBe('failed');
    expect(failed.reason).toContain('planning failed after 3 attempts');
    expect(failed.reason).toContain('dependency cycle: S1 -> S2 -> S1');
    expect(service.getTask(task.id).plans).toEqual([]);
    expect(promptOf(runs(task.id)[1]?.id as string)).toContain('dependency cycle: S1 -> S2 -> S1');
    planArtifactsGone(task);
  });

  it('counts a crashed run as an attempt and re-requests without a correction', async () => {
    const ok = JSON.parse(readFileSync(scenarioPath('plan-ok'), 'utf8')) as { prompts: unknown[] };
    const { planner } = harness({ prompts: [[{ exit: 3 }], ok.prompts[0]] });
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('awaiting_plan_approval');
    expect(runs(task.id).map((r) => r.state)).toEqual(['failed', 'succeeded']);
    expect(promptOf(runs(task.id)[1]?.id as string)).not.toContain('does not conform');
  });

  it('fails the task when every run crashes, with the run error in the reason', async () => {
    const { planner } = harness({ prompts: [[{ exit: 3 }]] });
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('failed');
    expect(runs(task.id)).toHaveLength(MAX_PLAN_ATTEMPTS);
    const failed = eventsOf(task.id, 'task.state_changed').at(-1)?.payload as { reason: string };
    expect(failed.reason).toMatch(/the planner run failed/);
    planArtifactsGone(task);
  });

  it('approves the plan at once in auto mode and readies the root subtasks', async () => {
    const { planner } = harness('plan-ok');
    const task = await newTask({ mode: 'auto' });

    const result = await planner.plan(task.id);

    expect(result.state).toBe('running');
    const detail = service.getTask(task.id);
    expect(detail.plans[0]?.status).toBe('approved');
    expect(detail.subtasks.map((s) => [s.key, s.state])).toEqual([
      ['S1', 'ready'],
      ['S2', 'pending'],
    ]);
  });

  it('uses the task planner agent over the configured role', async () => {
    const { planner } = harness('plan-ok', withPlanner('claude'));
    const task = await newTask({ plannerAgent: 'mock' });

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');
    expect(runs(task.id)[0]?.agentId).toBe('mock');
    expect(service.getTask(task.id).plans[0]?.authorAgent).toBe('mock');
  });

  it('plans on the pinned plan agent instead of roles.planner', async () => {
    const ok = JSON.parse(readFileSync(scenarioPath('plan-ok'), 'utf8')) as { prompts: unknown[] };
    const { planner, start } = harness(
      { models: ['p'], prompts: ok.prompts },
      withPlanner('claude'),
      new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
    );
    const task = await newTask();
    store.tasks.update(task.id, { models: { plan: { agent: 'mock', model: 'p' } } });

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'mock', model: 'p', modelSource: 'task' }),
    );
    expect(runs(task.id)[0]).toMatchObject({
      agentId: 'mock',
      modelRequested: 'p',
      modelSource: 'task',
    });
  });

  it('fails without running anything when the planner agent is not configured', async () => {
    const { planner, start } = harness('plan-ok', withPlanner('ghost'));
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('failed');
    expect(start).not.toHaveBeenCalled();
    const failed = eventsOf(task.id, 'task.state_changed').at(-1)?.payload as { reason: string };
    expect(failed.reason).toContain("planner agent 'ghost' is not configured");
  });

  it('fails planning without running anything when the planner agent lacks the planner role', async () => {
    const { planner, start } = harness('plan-ok', withPlanner('mock'), undefined, { roles: ['reviewer'] });
    const task = await newTask();

    const result = await planner.plan(task.id);

    expect(result.state).toBe('failed');
    expect(start).not.toHaveBeenCalled();
    const failed = eventsOf(task.id, 'task.state_changed').at(-1)?.payload as { reason: string };
    expect(failed.reason).toBe("planning failed: agent 'mock' does not have the planner role");
  });

  it('fails planning on a task plannerAgent without the planner role', async () => {
    const { planner, start } = harness('plan-ok', withPlanner('claude'), undefined, { roles: ['reviewer'] });
    const task = await newTask({ plannerAgent: 'mock' });

    expect((await planner.plan(task.id)).state).toBe('failed');
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses to amend with an agent that lacks the planner role', async () => {
    const { planner, start } = harness('plan-ok');
    const task = await newTask({ mode: 'auto' });
    await planner.plan(task.id);
    start.mockClear();
    store.tasks.update(task.id, { plannerAgent: 'mock' });
    const noRole = harness('plan-ok', withPlanner('mock'), undefined, { roles: ['reviewer'] });

    const err = await noRole.planner.amend(task.id, 'more subtasks').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(OrchestraError);
    expect((err as OrchestraError).code).toBe(ErrorCodes.InvalidState);
    expect((err as OrchestraError).message).toBe("planner agent 'mock' does not have the planner role");
    expect(noRole.start).not.toHaveBeenCalled();
  });

  it('rejects a task that is not a draft', async () => {
    const { planner } = harness('plan-ok');
    const task = await newTask();
    await planner.plan(task.id);

    const err = await planner.plan(task.id).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(OrchestraError);
    expect((err as OrchestraError).code).toBe(ErrorCodes.InvalidState);
  });

  it('plans a task again after it was paused during planning and resumed', async () => {
    const ok = JSON.parse(readFileSync(scenarioPath('plan-ok'), 'utf8')) as { prompts: unknown[] };
    const { planner } = harness({ prompts: [[{ sleep: 300 }, { stop: 'end_turn' }], ok.prompts[0]] });
    const task = await newTask();
    const planning = planner.plan(task.id);
    while (service.getTask(task.id).task.state !== 'planning') await new Promise((r) => setTimeout(r, 10));
    await service.transitionTask(task.id, 'paused', 'user');

    expect((await planning).state).toBe('paused');
    planArtifactsGone(task);
    await service.transitionTask(task.id, 'planning', 'resumed');

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');
    expect(service.getTask(task.id).plans).toHaveLength(1);
    expect(runs(task.id)).toHaveLength(2);
    planArtifactsGone(task);
  });

  it('treats a pause that lands while the plan is being saved as abandoning the plan', async () => {
    const { planner } = harness('plan-ok');
    const task = await newTask();
    const savePlan = service.savePlan.bind(service);
    vi.spyOn(service, 'savePlan').mockImplementationOnce(async (...args) => {
      await service.transitionTask(task.id, 'paused', 'user');
      return savePlan(...args);
    });

    expect((await planner.plan(task.id)).state).toBe('paused');
    expect(service.getTask(task.id).task.state).toBe('paused');
  });

  it('accepts schema-valid plans whose paths mean the whole repository', async () => {
    const { planner } = harness({
      prompts: [
        [
          {
            result: {
              summary: 'Two independent subtasks with odd paths.',
              subtasks: ['S1', 'S2'].map((key, i) => ({
                key,
                title: key,
                description: 'd',
                paths: [['', './'][i]],
                acceptance: ['done'],
                dependsOn: [],
              })),
            },
          },
        ],
      ],
    });
    const task = await newTask();

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');
    expect(runs(task.id)).toHaveLength(1);
    expect(eventsOf(task.id, 'plan.proposed')[0]?.payload).toMatchObject({
      warnings: { overlaps: [{ a: 'S1', b: 'S2' }] },
    });
  });

  it('leaves a task cancelled during planning alone', async () => {
    const { planner } = harness({ prompts: [[{ sleep: 300 }, { stop: 'end_turn' }]] });
    const task = await newTask();
    const planning = planner.plan(task.id);
    while (service.getTask(task.id).task.state !== 'planning') await new Promise((r) => setTimeout(r, 10));
    await service.transitionTask(task.id, 'cancelled', 'user');

    expect((await planning).state).toBe('cancelled');
    expect(service.getTask(task.id).plans).toEqual([]);
    planArtifactsGone(task);
  });

  it('creates amend worktree starting from integrationBranch when it exists', async () => {
    const { planner } = harness('plan-ok');
    const task = await newTask({ mode: 'auto' });
    // Run initial plan to approved state
    await planner.plan(task.id);
    expect(service.getTask(task.id).task.state).toBe('running');

    // Create a commit on integrationBranch to simulate merged subtask
    repo.git(['checkout', task.integrationBranch]);
    repo.write('new-feature.txt', 'implemented');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'merged subtask']);
    repo.git(['checkout', 'main']);

    const createWorktreeSpy = vi.spyOn(workspace, 'createWorktree');

    await planner.amend(task.id, 'please add more subtasks');

    expect(createWorktreeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        startPoint: task.integrationBranch,
      }),
    );
  });

  it('plan run uses quality tier; switches model once on model_unavailable', async () => {
    const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
    const ok = JSON.parse(readFileSync(scenarioPath('plan-ok'), 'utf8')) as { prompts: unknown[] };
    const { planner } = harness(
      {
        models: ['cx/fail-quality', 'gemini/ok-quality', 'ds/fast'],
        failModels: ['cx/fail-quality'],
        prompts: [ok.prompts[0]],
      },
      withPlanner('mock'),
      selector,
      {
        modelTiers: {
          'cx/fail-quality': { tier: 'quality', provider: 'openai' },
          'gemini/ok-quality': { tier: 'quality', provider: 'google' },
          'ds/fast': { tier: 'fast', provider: 'deepseek' },
        },
      },
    );
    const task = await newTask();
    const result = await planner.plan(task.id);
    expect(result.state).toBe('awaiting_plan_approval');
    const planRuns = runs(task.id);
    expect(planRuns).toHaveLength(2);
    expect(planRuns[0]).toMatchObject({
      kind: 'plan',
      modelRequested: 'cx/fail-quality',
      modelSource: 'auto',
      state: 'failed',
    });
    expect(planRuns[1]).toMatchObject({
      kind: 'plan',
      modelRequested: 'gemini/ok-quality',
      model: 'gemini/ok-quality',
      modelSource: 'auto',
      state: 'succeeded',
    });
  });

  describe('model awareness', () => {
    const modelTiers = {
      'cx/big': { tier: 'quality', provider: 'openai' },
      'ds/fast': { tier: 'fast', provider: 'deepseek' },
      'gemini/mid': { tier: 'balanced', provider: 'google' },
    };
    const planWithModels = (models: Record<string, string | undefined>) => ({
      models: Object.keys(modelTiers),
      prompts: [
        [
          {
            result: {
              summary: 'Pick models',
              subtasks: Object.entries(models).map(([key, preferredModel]) => ({
                key,
                title: key,
                description: 'd',
                paths: [`src/${key}/**`],
                acceptance: ['done'],
                dependsOn: [],
                complexity: 'low',
                ...(preferredModel ? { preferredModel } : {}),
              })),
            },
          },
        ],
      ],
    });
    const patch = { roles: ['planner', 'implementer'], modelTiers };

    it('plan.proposed payload carries warnings.models and the saved plan drops the unknown model', async () => {
      const { planner } = harness(
        planWithModels({ S1: 'zz/nope', S2: 'ds/fast', S3: undefined }),
        withPlanner('mock'),
        new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 }),
        patch,
      );
      const task = await newTask();

      expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');

      const saved = service.getTask(task.id).plans[0]?.body.subtasks;
      expect(saved?.map((s) => s.preferredModel)).toEqual([undefined, 'ds/fast', undefined]);
      expect(saved?.map((s) => s.complexity)).toEqual(['low', 'low', 'low']);
      expect(eventsOf(task.id, 'plan.proposed')[0]?.payload).toMatchObject({
        warnings: { models: [{ key: 'S1', preferredModel: 'zz/nope', reason: 'unknown_model' }] },
      });
    });

    it('lists models that are not cooling down, yet keeps a cooling model as a known one', async () => {
      const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
      selector.noteFailure('model_failed', 'mock', 'ds/fast');
      const { planner, inputs } = harness(
        planWithModels({ S1: 'ds/fast' }),
        withPlanner('mock'),
        selector,
        patch,
      );
      const task = await newTask();

      await planner.plan(task.id);

      expect(inputs[0]?.availableModels).toEqual([
        {
          agentId: 'mock',
          roles: ['planner', 'implementer'],
          models: [
            { id: 'cx/big', tier: 'quality', provider: 'openai' },
            { id: 'gemini/mid', tier: 'balanced', provider: 'google' },
          ],
        },
      ]);
      expect(service.getTask(task.id).plans[0]?.body.subtasks[0]?.preferredModel).toBe('ds/fast');
      expect(eventsOf(task.id, 'plan.proposed')[0]?.payload).toMatchObject({ warnings: { models: [] } });
    });

    it('offers no models and removes nothing when no agent has modelTiers', async () => {
      const { planner, inputs } = harness(planWithModels({ S1: 'zz/nope' }), withPlanner('mock'), undefined, {
        roles: ['planner', 'implementer'],
      });
      const task = await newTask();

      await planner.plan(task.id);

      expect(inputs[0]?.availableModels ?? []).toEqual([]);
      expect(service.getTask(task.id).plans[0]?.body.subtasks[0]?.preferredModel).toBe('zz/nope');
    });

    it('planner on sole model X failing model_failed does not re-run default as switch and leaves switch budget intact', async () => {
      const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
      const { planner } = harness(
        {
          models: ['X'],
          failModels: ['X'],
          prompts: [[{ result: { summary: 'ok', subtasks: [] } }]],
        },
        withPlanner('mock'),
        selector,
        { model: 'X' },
      );
      const task = await newTask();
      const result = await planner.plan(task.id);
      expect(result.state).toBe('failed');
      const planRuns = runs(task.id);
      expect(planRuns).toHaveLength(3); // MAX_PLAN_ATTEMPTS = 3 attempts, 1 run each (no switch run)
      expect(eventsOf(task.id, 'run.started').every((e) => (e.payload as Record<string, unknown>).fallbackFrom === undefined)).toBe(true);
      const key = { taskId: task.id, subtaskId: null, kind: 'plan' as const };
      expect(selector.consumeSwitch(key)).toBe(true);
      expect(selector.consumeSwitch(key)).toBe(true);
      expect(selector.consumeSwitch(key)).toBe(true);
      expect(selector.consumeSwitch(key)).toBe(false);
    });
  });
});

describe('Planner brief check', () => {
  const brief = (acceptance: string[]) => ({
    summary: 's',
    subtasks: [
      {
        key: 'S1',
        title: 'Greeting',
        description: 'Add src/greeting.txt.',
        paths: ['src/greeting.txt'],
        acceptance,
        dependsOn: [],
      },
    ],
  });
  const VAGUE = [{ result: brief(['It works correctly']) }];
  const SHARP = [{ result: brief(['src/greeting.txt contains "hello"']) }];
  const BAD = [{ result: { summary: 42 } }];
  const VAGUE_BRIEFS = [
    { key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'It works correctly' },
  ];
  const BRIEF_HEADER = 'Your plan is valid, but some subtask briefs are too vague';

  /** An amended plan: the concrete S1 of SHARP kept, plus a new S2. */
  const withS2 = (s2Acceptance: string[], s1Acceptance = ['src/greeting.txt contains "hello"']) => {
    const plan = brief(s1Acceptance);
    plan.subtasks.push({
      key: 'S2',
      title: 'Docs',
      description: 'Add docs/greeting.md.',
      paths: ['docs/greeting.md'],
      acceptance: s2Acceptance,
      dependsOn: [],
    });
    return [{ result: plan }];
  };

  const savedAcceptance = (taskId: string, version = 1, index = 0) =>
    service.getTask(taskId).plans.find((p) => p.version === version)?.body.subtasks[index]?.acceptance;
  const briefWarnings = (taskId: string) =>
    (eventsOf(taskId, 'plan.proposed').at(-1)?.payload as { warnings: { briefs: unknown } }).warnings.briefs;

  it('asks the planner once to sharpen a vague brief and keeps the sharpened plan', async () => {
    const { planner } = harness({ prompts: [VAGUE, SHARP] });
    const task = await newTask();

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');

    const [first, second] = runs(task.id);
    expect(runs(task.id)).toHaveLength(2);
    expect(promptOf(first?.id as string)).not.toContain(BRIEF_HEADER);
    expect(promptOf(second?.id as string)).toContain(BRIEF_HEADER);
    expect(promptOf(second?.id as string)).toContain('S1 acceptance: "It works correctly"');
    // A new session sees nothing of the first answer, so the prompt carries the plan to rewrite.
    expect(promptOf(second?.id as string)).toContain('Your plan was:');
    expect(promptOf(second?.id as string)).toContain('"title": "Greeting"');
    expect(savedAcceptance(task.id)).toEqual(['src/greeting.txt contains "hello"']);
    expect(briefWarnings(task.id)).toEqual([]);
  });

  it('saves a plan that stays vague after one rewrite, with the brief warnings', async () => {
    const { planner } = harness({ prompts: [VAGUE] });
    const task = await newTask();

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');

    expect(runs(task.id)).toHaveLength(2);
    expect(briefWarnings(task.id)).toEqual(VAGUE_BRIEFS);
  });

  it('falls back to the vague plan when the rewrite never yields a valid plan', async () => {
    const { planner } = harness({ prompts: [VAGUE, BAD, BAD] });
    const task = await newTask();

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');

    expect(runs(task.id)).toHaveLength(MAX_PLAN_ATTEMPTS);
    expect(promptOf(runs(task.id)[2]?.id as string)).toContain('does not conform');
    expect(savedAcceptance(task.id)).toEqual(['It works correctly']);
    expect(briefWarnings(task.id)).toEqual(VAGUE_BRIEFS);
  });

  it('saves a vague plan from the last attempt without another run', async () => {
    const { planner } = harness({ prompts: [BAD, BAD, VAGUE] });
    const task = await newTask();

    expect((await planner.plan(task.id)).state).toBe('awaiting_plan_approval');

    expect(runs(task.id)).toHaveLength(MAX_PLAN_ATTEMPTS);
    expect(briefWarnings(task.id)).toEqual(VAGUE_BRIEFS);
  });

  it('sharpens a vague brief before auto-approving', async () => {
    const { planner } = harness({ prompts: [VAGUE, SHARP] });
    const task = await newTask({ mode: 'auto' });

    await planner.plan(task.id);

    expect(runs(task.id)).toHaveLength(2);
    expect(service.getTask(task.id).plans[0]?.status).toBe('approved');
    expect(savedAcceptance(task.id)).toEqual(['src/greeting.txt contains "hello"']);
  });

  it('amend asks once to sharpen a vague new subtask', async () => {
    const { planner } = harness({
      prompts: [SHARP, withS2(['It works correctly']), withS2(['docs/greeting.md exists'])],
    });
    const task = await newTask({ mode: 'auto' });
    await planner.plan(task.id);
    expect(service.getTask(task.id).task.state).toBe('running');

    await planner.amend(task.id, 'please add docs');

    const amendRuns = runs(task.id).slice(1);
    expect(amendRuns).toHaveLength(2);
    expect(promptOf(amendRuns[1]?.id as string)).toContain(BRIEF_HEADER);
    expect(promptOf(amendRuns[1]?.id as string)).toContain('S2 acceptance: "It works correctly"');
    expect(service.getTask(task.id).plans.find((p) => p.version === 2)?.status).toBe('approved');
    expect(savedAcceptance(task.id, 2, 1)).toEqual(['docs/greeting.md exists']);
  });

  it('amend falls back to the vague plan when the rewrite never yields a valid plan', async () => {
    const { planner } = harness({ prompts: [SHARP, withS2(['It works correctly']), BAD, BAD] });
    const task = await newTask({ mode: 'auto' });
    await planner.plan(task.id);

    await planner.amend(task.id, 'please add docs');

    expect(runs(task.id).slice(1)).toHaveLength(MAX_PLAN_ATTEMPTS);
    expect(service.getTask(task.id).plans.find((p) => p.version === 2)?.status).toBe('approved');
    expect(savedAcceptance(task.id, 2, 1)).toEqual(['It works correctly']);
  });

  it('amend does not re-ask about vague subtasks carried over from the approved plan', async () => {
    // v1 stays vague after its one rewrite and is auto-approved; the amend keeps that S1 and adds a concrete S2.
    const { planner } = harness({
      prompts: [VAGUE, VAGUE, withS2(['docs/greeting.md mentions `greeting.txt`'], ['It works correctly'])],
    });
    const task = await newTask({ mode: 'auto' });
    await planner.plan(task.id);
    expect(runs(task.id)).toHaveLength(2);

    await planner.amend(task.id, 'please add docs');

    expect(runs(task.id)).toHaveLength(3);
    expect(service.getTask(task.id).plans.find((p) => p.version === 2)?.status).toBe('approved');
  });
});
