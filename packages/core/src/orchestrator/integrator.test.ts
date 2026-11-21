import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import type {
  AgentRole,
  ConfigV1,
  CoreEvent,
  ModelTier,
  PlanV1,
  RunKind,
  RunRecord,
  SubtaskRecord,
  TaskRecord,
} from '@orchestra/protocol';
import { ErrorCodes } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoApprove } from '../../test/helpers/engine-stubs.ts';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { loadConfig } from '../config/load.ts';
import type { LoadedConfig } from '../config/load.ts';
import { trustRepoAgent } from '../config/trust.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { readTranscript } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { repoDataDir } from '../util/paths.ts';
import { isAlive } from '../util/process-tree.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { Engine, MAX_CONFLICT_FIXES } from './engine.ts';
import type { EngineModules, ReviewEngine } from './engine.ts';
import { UNAPPROVED_PLAN_VERIFY_HINT, UNTRUSTED_VERIFY_HINT, createIntegrator } from './integrator.ts';
import { createVerifyRunner } from './verify-runner.ts';
import type { RunVerifyCommand } from './verify-runner.ts';

// Every run spawns the mock agent (a real Node process); verify commands are small Node scripts.
vi.setConfig({ testTimeout: 60_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let engine: Engine | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-integ-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  engine = undefined;
  writeFileSync(path.join(home, 'verify.mjs'), VERIFY_SCRIPT);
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

const SECRET = 'sk-ant-' + 'z'.repeat(32);

/** The verify command fixture: `<mode> <args...>`, run with the integration worktree as cwd. */
const VERIFY_SCRIPT = `
import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const [mode, ...args] = process.argv.slice(2);
if (mode === 'check') {
  const [log, ...files] = args;
  appendFileSync(log, process.cwd() + '\\n');
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length > 0) {
    console.log('token ${SECRET}');
    console.error('FAIL missing ' + missing.join(', '));
    process.exit(1);
  }
  console.log('all present');
} else if (mode === 'mark') {
  writeFileSync(args[0], 'ran');
} else if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(args[0], String(child.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'once') {
  if (!existsSync(args[0])) writeFileSync(args[0], 'x');
} else if (mode === 'hang-once') {
  if (!existsSync(args[0])) {
    writeFileSync(args[0], 'started');
    setInterval(() => {}, 1000);
  }
}
`;

const verify = (...args: string[]) =>
  [process.execPath, path.join(home, 'verify.mjs'), ...args].map((a) => `"${a}"`).join(' ');
const checkLog = () => path.join(home, 'check.log');
const check = (...files: string[]) => verify('check', checkLog(), ...files);

type Scenario = string | object;
/** `stateful`: one prompt counter across the agent's processes, so `prompts[n]` is its n-th run. */
type AgentSpec = {
  scenario: Scenario;
  maxConcurrent?: number;
  stateful?: string;
  model?: string;
  modelTiers?: Record<string, { tier: ModelTier; provider?: string }>;
  modelByKind?: Partial<Record<RunKind, string>>;
};

let scenarioCount = 0;
function scenarioFile(scenario: Scenario): string {
  if (typeof scenario === 'string') return scenarioPath(scenario);
  const file = path.join(home, `scenario-${++scenarioCount}.json`);
  writeFileSync(file, JSON.stringify(scenario));
  return file;
}

function mockAgent(spec: AgentSpec, roles: AgentRole[]) {
  return {
    transport: 'acp' as const,
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: {
      ORCHESTRA_MOCK_SCENARIO: scenarioFile(spec.scenario),
      ...(spec.stateful ? { ORCHESTRA_MOCK_STATE_FILE: path.join(home, `state-${spec.stateful}`) } : {}),
    },
    roles,
    maxConcurrent: spec.maxConcurrent ?? 2,
    model: spec.model,
    modelTiers: spec.modelTiers,
    modelByKind: spec.modelByKind,
  };
}

const subtask = (key: string, extra: Partial<PlanV1['subtasks'][number]> = {}) => ({
  key,
  title: `Subtask ${key}`,
  description: `Write src/${key}.txt.`,
  paths: [`src/${key}.txt`],
  acceptance: [`src/${key}.txt exists`],
  dependsOn: [],
  ...extra,
});

const planOf = (subtasks: ReturnType<typeof subtask>[], planVerify?: string[]): PlanV1 => ({
  summary: 'test plan',
  subtasks,
  ...(planVerify ? { verify: planVerify } : {}),
});

type Harness = {
  engine: Engine;
  workspace: WorkspaceManager;
  releases: string[];
  verifyCalls: Parameters<RunVerifyCommand>[0][];
  setLoaded: (loaded: LoadedConfig) => void;
  /** ORCHESTRA_TASK.md of a worktree as it was when its changes were committed. */
  taskFilesAtCommit: string[];
};

function baseConfig(opts: {
  agents: Record<string, AgentSpec>;
  implementers?: string[];
  plan: PlanV1;
  verify?: string[];
  maxParallelRuns?: number;
  maxIntegrationFixes?: number;
  limits?: ConfigV1['limits'];
  denyCommands?: string[];
  allowCommands?: string[];
  mode?: 'auto' | 'step';
}): ConfigV1 {
  return {
    version: 1,
    agents: {
      planner: mockAgent({ scenario: { prompts: [[{ result: opts.plan }]] } }, ['planner']),
      ...Object.fromEntries(
        Object.entries(opts.agents).map(([id, spec]) => [id, mockAgent(spec, ['implementer'])]),
      ),
    },
    roles: { planner: 'planner', implementers: opts.implementers ?? Object.keys(opts.agents), reviewers: [] },
    orchestration: {
      mode: opts.mode ?? 'auto',
      maxParallelRuns: opts.maxParallelRuns ?? 3,
      maxReviewRounds: 2,
      ...(opts.maxIntegrationFixes === undefined ? {} : { maxIntegrationFixes: opts.maxIntegrationFixes }),
    },
    ...(opts.verify ? { verify: opts.verify } : {}),
    limits: opts.limits ?? {},
    ...(opts.denyCommands || opts.allowCommands
      ? {
          permissions: {
            ...(opts.denyCommands ? { denyCommands: opts.denyCommands } : {}),
            ...(opts.allowCommands ? { allowCommands: opts.allowCommands } : {}),
          },
        }
      : {}),
    git: { branchPrefix: 'orchestra/' },
  };
}

function start(
  opts: Parameters<typeof baseConfig>[0] & {
    loaded?: LoadedConfig;
    reviewEngine?: (modules: EngineModules) => ReviewEngine;
  },
): Harness {
  let loaded: LoadedConfig = opts.loaded ?? {
    config: baseConfig(opts),
    errors: [],
    warnings: [],
    sources: [],
    untrustedAgents: [],
    untrustedVerify: false,
  };
  const bus = createEventBus();
  const logger = createTestLogger();
  const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  const taskFilesAtCommit: string[] = [];
  const commitAll = workspace.commitAll.bind(workspace);
  vi.spyOn(workspace, 'commitAll').mockImplementation((worktree, message) => {
    const file = path.join(worktree, 'ORCHESTRA_TASK.md');
    if (existsSync(file)) taskFilesAtCommit.push(readFileSync(file, 'utf8'));
    return commitAll(worktree, message);
  });
  const verifyCalls: Harness['verifyCalls'] = [];
  const realRunner = createVerifyRunner();
  const created = new Engine({
    store,
    bus,
    workspace,
    configService: { get: () => loaded, onChange: () => () => {} },
    broker: createPermissionBroker({
      store,
      publisher: createEventPublisher(store, bus),
      clock: systemClock,
      asker: async () => 'deny',
      logger,
    }),
    logger,
    reviewEngine: opts.reviewEngine ?? autoApprove,
    integrator: (modules) =>
      createIntegrator(modules, {
        runVerify: (input) => {
          verifyCalls.push(input);
          return realRunner(input);
        },
      }),
    registryOptions: {
      probe: async () => ({ ready: true, installed: true, authenticated: 'unknown', detail: 'ok' }),
    },
    rateLimitDelaysMs: [1, 1, 1],
  });
  const releases: string[] = [];
  const release = created.registry.release.bind(created.registry);
  vi.spyOn(created.registry, 'release').mockImplementation((id) => {
    releases.push(id);
    release(id);
  });
  created.start();
  engine = created;
  return {
    engine: created,
    workspace,
    releases,
    verifyCalls,
    taskFilesAtCommit,
    setLoaded: (next) => (loaded = next),
  };
}

async function runTask(h: Harness, mode: 'auto' | 'step' = 'auto'): Promise<TaskRecord> {
  const task = await h.engine.taskService.createTask({
    title: 'Integrate',
    description: 'Do it',
    mode,
  });
  if (mode === 'step') {
    await h.engine.settled();
    await h.engine.taskService.approvePlan(task.id, 1);
  }
  await h.engine.settled();
  return task;
}

const events = (taskId: string, type?: string): CoreEvent[] =>
  store.events.since(0, taskId).filter((e) => type === undefined || e.type === type);
const payloads = (taskId: string, type: string) =>
  events(taskId, type).map((e) => e.payload as Record<string, unknown>);
/** The task's states from plan approval on. */
const taskStates = (taskId: string) => {
  const states = payloads(taskId, 'task.state_changed').map((p) => p.to);
  return states.slice(states.indexOf('running'));
};
const taskOf = (taskId: string) => store.tasks.get(taskId)!;
const subtaskOf = (taskId: string, key: string): SubtaskRecord =>
  store.subtasks.listByTask(taskId).find((s) => s.key === key)!;
const runsOf = (taskId: string): RunRecord[] =>
  store.runs.listByTask(taskId).filter((r) => r.kind !== 'plan');
const promptOf = (runId: string): string =>
  (readTranscript(repo.path, runId).find((r) => r.dir === 'in')?.data as { text: string }).text;
const files = (ref: string) => repo.git(['ls-tree', '-r', '--name-only', ref]).split('\n');
const lastStateChange = (taskId: string, to: string) =>
  payloads(taskId, 'task.state_changed')
    .filter((p) => p.to === to)
    .at(-1);

function expectMainRepoUntouched(head: string): void {
  expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
  expect(repo.git(['branch', '--show-current'])).toBe('main');
  expect(repo.git(['status', '--porcelain'])).toBe('');
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const IMPLEMENT = 'implement-per-subtask';

describe('merging and verification', () => {
  it('merges two subtasks --no-ff in the integration worktree, verifies there and waits for the user', async () => {
    const head = repo.git(['rev-parse', 'HEAD']);
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1'), subtask('S2')]),
      verify: [check('src/S1.txt', 'src/S2.txt'), check('README.md')],
    });
    const task = await runTask(h);

    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toBeUndefined();
    expect(taskStates(task.id)).toEqual(['running', 'integrating', 'awaiting_user_review']);
    expect(lastStateChange(task.id, 'awaiting_user_review')).toMatchObject({ reason: 'verification passed' });

    const integration = h.workspace.worktreePath(task.id, 'integration');
    for (const key of ['S1', 'S2']) {
      expect(subtaskOf(task.id, key).state).toBe('merged');
      expect(files(task.integrationBranch)).toContain(`src/${key}.txt`);
    }
    const merges = repo.git(['log', '--merges', '--format=%s', task.integrationBranch]).split('\n').sort();
    expect(merges).toEqual(['[orchestra] merge S1: Subtask S1', '[orchestra] merge S2: Subtask S2']);
    expect(repo.git(['rev-parse', 'HEAD'], integration)).toBe(
      repo.git(['rev-parse', task.integrationBranch]),
    );

    // Both commands ran in the integration worktree, in order.
    expect(h.verifyCalls.map((c) => c.cwd)).toEqual([integration, integration]);
    expect(readFileSync(checkLog(), 'utf8').trim().split('\n')).toEqual([integration, integration]);
    const results = payloads(task.id, 'integration.result');
    expect(results).toEqual([
      expect.objectContaining({
        scope: 'command',
        ok: true,
        command: check('src/S1.txt', 'src/S2.txt'),
        exitCode: 0,
      }),
      expect.objectContaining({ scope: 'command', ok: true, command: check('README.md'), exitCode: 0 }),
      expect.objectContaining({ scope: 'attempt', ok: true, attempt: 1, source: 'config' }),
    ]);
    const logPath = results[0]!.logPath as string;
    expect(path.dirname(logPath)).toBe(path.join(repoDataDir(repo.path), 'logs', task.id));
    expect(path.basename(logPath)).toMatch(/^verify-[0-9A-Z]{26}-1-1\.log$/);
    expect(results[1]!.logPath).toBe(logPath.replace(/-1-1\.log$/, '-1-2.log'));
    expect(readFileSync(logPath, 'utf8')).toContain('all present');
    // Verify commands are policy decisions.
    expect(payloads(task.id, 'permission.resolved')).toEqual([
      expect.objectContaining({
        tool: 'verify',
        decision: 'allow_once',
        decidedBy: 'policy',
        reason: 'approved_config',
      }),
      expect.objectContaining({ tool: 'verify', decision: 'allow_once', decidedBy: 'policy' }),
    ]);
    expectMainRepoUntouched(head);
  });

  it("falls back to the approved plan's verify commands when the config has none", async () => {
    const marker = path.join(home, 'plan-verify-ran');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [verify('mark', marker)]),
      allowCommands: ['node *verify.mjs mark*'],
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(existsSync(marker)).toBe(true);
    expect(payloads(task.id, 'integration.result').at(-1)).toMatchObject({ ok: true, source: 'plan' });
    expect(payloads(task.id, 'permission.resolved')).toEqual([
      expect.objectContaining({ tool: 'verify', reason: 'allow_list' }),
    ]);
  });

  it('serialises the merges of one task', async () => {
    let approvals = 0;
    // Both subtasks reach the merge at the same moment.
    const approveTogether = ({ taskService }: EngineModules): ReviewEngine => ({
      review: async (id) => {
        await taskService.transitionSubtask(id, 'approved', 'stub review');
        approvals++;
        await waitFor(() => approvals === 2);
      },
    });
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1'), subtask('S2')]),
      reviewEngine: approveTogether,
    });
    let active = 0;
    let maxActive = 0;
    const mergeNoFf = h.workspace.mergeNoFf.bind(h.workspace);
    vi.spyOn(h.workspace, 'mergeNoFf').mockImplementation(async (...args) => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        return await mergeNoFf(...args);
      } finally {
        active--;
      }
    });
    const task = await runTask(h);
    expect(h.workspace.mergeNoFf).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    expect(store.subtasks.listByTask(task.id).map((s) => s.state)).toEqual(['merged', 'merged']);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
  });

  it('never integrates while a subtask is failed: the task stays running for the user', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, beta: { scenario: 'crash' } },
      plan: planOf([subtask('S1', { preferredAgent: 'alpha' }), subtask('S2', { preferredAgent: 'beta' })]),
      verify: [check()],
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(subtaskOf(task.id, 'S2').state).toBe('failed');
    expect(taskOf(task.id).state).toBe('running');
    expect(taskStates(task.id)).toEqual(['running']);
    expect(h.verifyCalls).toHaveLength(0);
    expect(events(task.id, 'integration.result')).toHaveLength(0);
    await expect(h.engine.taskService.startIntegration(task.id)).rejects.toMatchObject({
      code: ErrorCodes.InvalidState,
    });
  });
});

describe('merge conflicts', () => {
  const sharedReport = { status: 'done', summary: 'done', changedFiles: ['shared.txt'] };
  /** S1 (alpha) merges first; S2 (beta) then conflicts, and beta's later runs do `fixSteps`. */
  const conflictPair = (fixSteps: object[]) => ({
    agents: {
      alpha: { scenario: 'implement-shared-file' },
      beta: {
        scenario: {
          prompts: [
            [
              { sleep: 1500 },
              { writeFile: { path: 'shared.txt', content: 'written by {{subtaskKey}}\n', via: 'direct' } },
              { result: sharedReport },
            ],
            fixSteps,
          ],
        },
        stateful: 'beta',
      },
    },
    plan: planOf([subtask('S1', { preferredAgent: 'alpha' }), subtask('S2', { preferredAgent: 'beta' })]),
    maxParallelRuns: 2,
  });

  it.each([
    [
      'leaves conflict markers',
      [
        {
          writeFile: {
            path: 'shared.txt',
            content: '<<<<<<< HEAD\nwritten by S2\n=======\nwritten by S1\n>>>>>>> int\n',
            via: 'direct',
          },
        },
        { result: sharedReport },
      ],
    ],
    ['changes nothing', [{ result: sharedReport }]],
  ])(
    'never commits a conflict fix that %s: one retry, then blocked merge_conflict',
    async (_name, fixSteps) => {
      const h = start(conflictPair(fixSteps));
      const task = await runTask(h);

      const s2 = subtaskOf(task.id, 'S2');
      expect(subtaskOf(task.id, 'S1').state).toBe('merged');
      expect(s2.state).toBe('blocked');
      expect(
        payloads(task.id, 'subtask.state_changed')
          .filter((p) => p.subtaskId === s2.id)
          .at(-1),
      ).toMatchObject({
        to: 'blocked',
        reason: 'merge_conflict',
        conflicts: ['shared.txt'],
        unresolved: true,
      });
      const fixes = runsOf(task.id).filter((r) => r.kind === 'fix');
      expect(fixes.map((r) => [r.subtaskId, r.state])).toEqual([
        [s2.id, 'succeeded'],
        [s2.id, 'succeeded'],
      ]);
      expect(promptOf(fixes[1]!.id)).toContain('left conflict markers in shared.txt');
      // Nothing was committed: the branch holds only the implementation, no merge commit with markers.
      expect(repo.git(['rev-list', '--parents', '-n', '1', s2.branch!]).split(' ')).toHaveLength(2);
      expect(repo.git(['show', `${s2.branch}:shared.txt`])).toBe('written by S2');
      expect(repo.git(['show', `refs/orchestra/stash/${fixes[0]!.id}:shared.txt`])).toContain('<<<<<<<');
      expect(await h.workspace.mergeInProgress(s2.worktreePath!)).toBe(false);
      expect(s2.baseCommit).toBe(task.baseCommit);
      expect(taskOf(task.id).state).toBe('running');
    },
  );

  it('keeps the base commit when the conflict fix fails and its merge is dropped', async () => {
    const h = start(conflictPair([{ exit: 3 }]));
    const task = await runTask(h);

    const s2 = subtaskOf(task.id, 'S2');
    expect(s2.state).toBe('failed');
    expect(
      runsOf(task.id)
        .filter((r) => r.kind === 'fix')
        .map((r) => r.state),
    ).toEqual(['failed', 'failed']);
    expect(s2.baseCommit).toBe(task.baseCommit);
    expect(await h.workspace.mergeInProgress(s2.worktreePath!)).toBe(false);
  });

  it('has the implementer resolve a conflict in a fix run, reviews again and merges', async () => {
    const h = start({
      agents: { alpha: { scenario: 'implement-shared-file' } },
      plan: planOf([subtask('S1'), subtask('S2')]),
      maxParallelRuns: 2,
    });
    const task = await runTask(h);

    expect(store.subtasks.listByTask(task.id).map((s) => s.state)).toEqual(['merged', 'merged']);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    const fixRuns = runsOf(task.id).filter((r) => r.kind === 'fix');
    expect(fixRuns).toHaveLength(1);
    const fixed = store.subtasks.get(fixRuns[0]!.subtaskId!)!;
    const other = store.subtasks.listByTask(task.id).find((s) => s.id !== fixed.id)!;

    // The fix run was told about the conflict and resolved it on the subtask's branch.
    const prompt = promptOf(fixRuns[0]!.id);
    expect(prompt).toContain('You are resolving merge conflicts');
    expect(prompt).not.toContain('issues the reviewer found');
    const taskFile = h.taskFilesAtCommit.find((f) => f.includes('## Merge conflicts'))!;
    expect(taskFile).toContain('`shared.txt`');
    expect(taskFile).toContain(`\`${task.integrationBranch}\``);
    expect(taskFile).toContain('kind: fix');

    // The branch now merges the integration tip that held the other subtask; the next review diffed from there.
    const otherMerge = repo
      .git(['log', '--merges', '--format=%H %s', task.integrationBranch])
      .split('\n')
      .find((l) => l.endsWith(`merge ${other.key}: ${other.title}`))!
      .split(' ')[0]!;
    expect(fixed.baseCommit).toBe(otherMerge);
    const parents = repo.git(['rev-list', '--parents', '-n', '1', fixed.headCommit!]).split(' ');
    expect(parents).toHaveLength(3);
    expect(parents).toContain(otherMerge);
    const reviews = payloads(task.id, 'subtask.state_changed').filter(
      (p) => p.subtaskId === fixed.id && p.to === 'in_review',
    );
    expect(reviews).toHaveLength(2);
    expect(repo.git(['show', `${task.integrationBranch}:shared.txt`])).toBe(`written by ${fixed.key}`);
    expect(h.releases).toHaveLength(3);
  });

  it(`blocks the subtask with merge_conflict after ${MAX_CONFLICT_FIXES} fix runs that leave the conflict`, async () => {
    // The "fix" keeps rewriting the subtask's own file only, so the merge check keeps failing.
    const h = start({
      agents: { alpha: { scenario: 'implement-shared-file' } },
      plan: planOf([subtask('S1'), subtask('S2')]),
      maxParallelRuns: 2,
    });
    const merge = h.workspace.checkMerge.bind(h.workspace);
    let calls = 0;
    vi.spyOn(h.workspace, 'checkMerge').mockImplementation(async (target, source) => {
      const result = await merge(target, source);
      // From the second subtask on, every check reports the conflict.
      return ++calls > 1 ? { clean: false, conflicts: ['shared.txt'] } : result;
    });
    const task = await runTask(h);
    const blocked = store.subtasks.listByTask(task.id).find((s) => s.state === 'blocked')!;
    expect(blocked).toBeDefined();
    expect(
      payloads(task.id, 'subtask.state_changed').filter(
        (p) => p.subtaskId === blocked.id && p.to === 'blocked',
      ),
    ).toEqual([expect.objectContaining({ reason: 'merge_conflict', conflicts: ['shared.txt'] })]);
    expect(runsOf(task.id).filter((r) => r.kind === 'fix')).toHaveLength(MAX_CONFLICT_FIXES);
    expect(taskOf(task.id).state).toBe('running');
  });

  it('keeps the model for the first conflict fix and escalates one tier for the second', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: {
            ...(JSON.parse(readFileSync(scenarioPath('implement-shared-file'), 'utf8')) as object),
            models: ['gemini/balanced', 'cx/quality'],
          },
          modelTiers: {
            'gemini/balanced': { tier: 'balanced', provider: 'google' },
            'cx/quality': { tier: 'quality', provider: 'openai' },
          },
        },
      },
      plan: planOf([subtask('S1'), subtask('S2')]),
      maxParallelRuns: 2,
    });
    const merge = h.workspace.checkMerge.bind(h.workspace);
    let calls = 0;
    vi.spyOn(h.workspace, 'checkMerge').mockImplementation(async (target, source) => {
      const result = await merge(target, source);
      return ++calls > 1 ? { clean: false, conflicts: ['shared.txt'] } : result;
    });
    const task = await runTask(h);

    const blocked = store.subtasks.listByTask(task.id).find((s) => s.state === 'blocked')!;
    const fixes = runsOf(task.id).filter((r) => r.kind === 'fix' && r.subtaskId === blocked.id);
    expect(fixes.map((r) => [r.modelRequested, r.modelSource])).toEqual([
      ['gemini/balanced', 'auto'],
      ['cx/quality', 'auto'],
    ]);
  });
});

describe('integration fixes', () => {
  it('runs integrate_fix in the integration worktree after a failed verify, commits it and verifies again', async () => {
    const head = repo.git(['rev-parse', 'HEAD']);
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, fixer: { scenario: 'integrate-fix-ok' } },
      implementers: ['fixer', 'alpha'],
      plan: planOf([subtask('S1', { preferredAgent: 'alpha' })]),
      verify: [check('src/S1.txt', 'src/fixed.txt')],
    });
    const startRun = vi.spyOn(h.engine.runManager, 'start');
    const task = await runTask(h);

    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toBeUndefined();
    expect(taskStates(task.id)).toEqual([
      'running',
      'integrating',
      'running',
      'integrating',
      'awaiting_user_review',
    ]);
    const fix = runsOf(task.id).find((r) => r.kind === 'integrate_fix')!;
    const integration = h.workspace.worktreePath(task.id, 'integration');
    expect(fix).toMatchObject({ agentId: 'fixer', state: 'succeeded' });
    expect(fix.subtaskId).toBeUndefined();
    expect(startRun.mock.calls.map(([input]) => input).filter((i) => i.kind === 'integrate_fix')).toEqual([
      expect.objectContaining({ agentId: 'fixer', mode: 'edit', cwd: integration }),
    ]);
    expect(repo.git(['log', '-1', '--format=%s', task.integrationBranch])).toBe(
      '[orchestra] integrate_fix 1 (fixer)',
    );
    expect(files(task.integrationBranch)).toContain('src/fixed.txt');

    // The prompt carries the failing command and its output, redacted like the log on disk.
    const prompt = promptOf(fix.id);
    expect(prompt).toContain(check('src/S1.txt', 'src/fixed.txt'));
    expect(prompt).toContain('FAIL missing src/fixed.txt');
    expect(prompt).not.toContain(SECRET);
    const results = payloads(task.id, 'integration.result');
    expect(results.map((r) => [r.scope, r.attempt, r.ok])).toEqual([
      ['command', 1, false],
      ['attempt', 1, false],
      ['command', 2, true],
      ['attempt', 2, true],
    ]);
    const failedLog = readFileSync(results[0]!.logPath as string, 'utf8');
    expect(failedLog).toContain('FAIL missing src/fixed.txt');
    expect(failedLog).toContain('[REDACTED:anthropic]');
    expect(failedLog).not.toContain(SECRET);
    expect(results[0]).toMatchObject({ exitCode: 1 });
    expect(h.releases.filter((id) => id === 'fixer')).toEqual(['fixer']);
    for (const id of h.engine.registry.ids()) expect(h.engine.registry.activeRuns(id)).toBe(0);
    expectMainRepoUntouched(head);
  });

  it('hands the task to the user with verifyFailed once the integration fixes are used up', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [check('never-there.txt')],
      maxIntegrationFixes: 1,
    });
    const task = await runTask(h);

    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(h.engine.taskService.getTask(task.id).task.integration).toEqual({ verifyFailed: true });
    expect(lastStateChange(task.id, 'awaiting_user_review')).toMatchObject({
      reason: 'verify_failed',
      verifyFailed: true,
      integrationFixes: 1,
      command: check('never-there.txt'),
    });
    expect(runsOf(task.id).filter((r) => r.kind === 'integrate_fix')).toHaveLength(1);
    expect(h.verifyCalls).toHaveLength(2);
  });

  it('kills a verify command that runs past runHardTimeoutSec, with its process tree, as a failure', async () => {
    const pidFile = path.join(home, 'grandchild.pid');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [verify('hang', pidFile)],
      maxIntegrationFixes: 0,
      limits: { runHardTimeoutSec: 3 },
    });
    const task = await runTask(h);

    expect(h.verifyCalls.map((c) => c.timeoutMs)).toEqual([3000]);
    expect(payloads(task.id, 'integration.result')[0]).toMatchObject({
      ok: false,
      exitCode: null,
      timedOut: true,
    });
    expect(taskOf(task.id).integration).toEqual({ verifyFailed: true });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitFor(() => !isAlive(pid), 5000);
  });

  it('stops verification when the task is paused and verifies again after the resume', async () => {
    const state = path.join(home, 'hang-once');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [verify('hang-once', state)],
    });
    const task = await h.engine.taskService.createTask({ title: 'Pause', description: 'x', mode: 'auto' });
    await waitFor(() => existsSync(state));
    await h.engine.taskService.transitionTask(task.id, 'paused', 'user pause');
    await h.engine.settled();
    expect(taskOf(task.id).state).toBe('paused');
    expect(events(task.id, 'integration.result')).toHaveLength(0);

    await h.engine.taskService.transitionTask(task.id, 'integrating', 'user resume');
    await h.engine.settled();
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(h.verifyCalls).toHaveLength(2);
    // The second integration keeps the first one's log.
    const [first, second] = h.verifyCalls.map((c) => c.logPath);
    expect(second).not.toBe(first);
    expect(existsSync(first!)).toBe(true);
  });
});

describe('verify command policy', () => {
  it('runs no untrusted repo verify command and blocks with a hint; once trusted it runs', async () => {
    const marker = path.join(home, 'repo-verify-ran');
    mkdirSync(path.join(repo.path, '.orchestra'), { recursive: true });
    writeFileSync(
      path.join(repo.path, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({ version: 1, verify: [verify('mark', marker)] }),
    );
    const opts = { agents: { alpha: { scenario: IMPLEMENT } }, plan: planOf([subtask('S1')]) };
    const homeDir = process.env.ORCHESTRA_HOME!;
    const load = () => loadConfig(repo.path, { homeDir, overrides: baseConfig(opts) });
    expect(load()).toMatchObject({ errors: [], untrustedVerify: true });
    const h = start({ ...opts, loaded: load() });

    const blocked = await runTask(h);
    expect(h.verifyCalls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(taskOf(blocked.id).state).toBe('awaiting_user_review');
    expect(taskOf(blocked.id).integration).toEqual({ verifyBlocked: 'untrusted_verify' });
    expect(lastStateChange(blocked.id, 'awaiting_user_review')).toMatchObject({
      reason: 'untrusted_verify',
      verifyBlocked: 'untrusted_verify',
      hint: UNTRUSTED_VERIFY_HINT,
    });
    expect(payloads(blocked.id, 'integration.result')).toEqual([
      expect.objectContaining({ ok: false, reason: 'untrusted_verify' }),
    ]);

    trustRepoAgent({ repoPath: repo.path, homeDir });
    h.setLoaded(load());
    const trusted = await runTask(h);
    expect(existsSync(marker)).toBe(true);
    expect(taskOf(trusted.id).state).toBe('awaiting_user_review');
    expect(taskOf(trusted.id).integration).toBeUndefined();
  });

  it('does not run a verify command that matches denyCommands', async () => {
    const marker = path.join(home, 'denied-ran');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [verify('mark', marker)],
      denyCommands: ['node *verify.mjs mark*'],
    });
    const task = await runTask(h);
    expect(h.verifyCalls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(taskOf(task.id).integration).toEqual({ verifyBlocked: 'denied_command' });
    expect(payloads(task.id, 'permission.resolved')).toEqual([
      expect.objectContaining({
        tool: 'verify',
        decision: 'reject',
        decidedBy: 'policy',
        reason: 'deny_list',
      }),
    ]);
    expect(runsOf(task.id).filter((r) => r.kind === 'integrate_fix')).toHaveLength(0);
  });

  it('blocks auto-mode plan verify commands not in allowCommands without spawning process', async () => {
    const marker = path.join(home, 'unapproved-plan-ran');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [verify('mark', marker)]),
    });
    const task = await runTask(h);
    expect(h.verifyCalls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toEqual({ verifyBlocked: 'unapproved_plan_verify' });
    expect(lastStateChange(task.id, 'awaiting_user_review')).toMatchObject({
      reason: `unapproved_plan_verify: ${verify('mark', marker)}`,
      verifyBlocked: 'unapproved_plan_verify',
      hint: UNAPPROVED_PLAN_VERIFY_HINT,
    });
    expect(payloads(task.id, 'integration.result')).toEqual([
      expect.objectContaining({ ok: false, reason: 'unapproved_plan_verify' }),
      expect.objectContaining({ ok: false, reason: 'unapproved_plan_verify' }),
    ]);
    expect(runsOf(task.id).filter((r) => r.kind === 'integrate_fix')).toHaveLength(0);
  });

  it('runs auto-mode plan verify command when single command matches allowCommands', async () => {
    const marker = path.join(home, 'allowed-plan-ran');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [verify('mark', marker)]),
      allowCommands: ['node *verify.mjs mark*'],
    });
    const task = await runTask(h);
    expect(h.verifyCalls).toHaveLength(1);
    expect(existsSync(marker)).toBe(true);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toBeUndefined();
    expect(payloads(task.id, 'permission.resolved')).toEqual([
      expect.objectContaining({
        tool: 'verify',
        decision: 'allow_once',
        decidedBy: 'policy',
        reason: 'allow_list',
      }),
    ]);
  });

  it('blocks auto-mode plan verify command with shell syntax even if prefix matches allowCommands', async () => {
    const marker = path.join(home, 'compound-plan-ran');
    const compound = `${verify('mark', marker)} && echo pwned`;
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [compound]),
      allowCommands: ['node *verify.mjs mark*'],
    });
    const task = await runTask(h);
    expect(h.verifyCalls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toEqual({ verifyBlocked: 'unapproved_plan_verify' });
  });

  it('runs plan verify command in step mode without allowCommands', async () => {
    const marker = path.join(home, 'step-plan-ran');
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [verify('mark', marker)]),
      mode: 'step',
    });
    const task = await runTask(h, 'step');
    expect(h.verifyCalls).toHaveLength(1);
    expect(existsSync(marker)).toBe(true);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toBeUndefined();
    expect(payloads(task.id, 'permission.resolved')).toEqual([
      expect.objectContaining({
        tool: 'verify',
        decision: 'allow_once',
        decidedBy: 'policy',
        reason: 'approved_plan',
      }),
    ]);
  });

  it('falls back to plan verify when repo config sets verify: [] without requiring trust', async () => {
    const homeMarker = path.join(home, 'home-verify-ran');
    const planMarker = path.join(home, 'plan-verify-ran');
    const homeDir = path.join(home, 'home');
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ version: 1, verify: [verify('mark', homeMarker)] }),
    );
    mkdirSync(path.join(repo.path, '.orchestra'), { recursive: true });
    writeFileSync(
      path.join(repo.path, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({ version: 1, verify: [] }),
    );

    const opts = {
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')], [verify('mark', planMarker)]),
      allowCommands: ['node *verify.mjs mark*'],
    };
    const loaded = loadConfig(repo.path, { homeDir, overrides: baseConfig(opts) });
    expect(loaded.untrustedVerify).toBe(false);

    const h = start({
      ...opts,
      loaded,
    });
    const task = await runTask(h);
    expect(existsSync(homeMarker)).toBe(false);
    expect(existsSync(planMarker)).toBe(true);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(taskOf(task.id).integration).toBeUndefined();
  });

  it('integrate_fix uses quality tier and records modelSource', async () => {
    const report = (file: string) => ({ status: 'done', summary: 'done', changedFiles: [file] });
    const write = (file: string) => ({ writeFile: { path: file, content: 'x\n', via: 'direct' } });
    const h = start({
      agents: {
        alpha: {
          scenario: {
            models: ['gemini/flash', 'cx/quality'],
            prompts: [
              [write('src/S1.txt'), { result: report('src/S1.txt') }],
              [write('src/fixed.txt'), { result: report('src/fixed.txt') }],
            ],
          },
          stateful: 'alpha',
          modelTiers: {
            'gemini/flash': { tier: 'balanced', provider: 'google' },
            'cx/quality': { tier: 'quality', provider: 'openai' },
          },
        },
      },
      plan: planOf([subtask('S1')]),
      verify: [check('src/S1.txt', 'src/fixed.txt')],
    });
    const task = await runTask(h);

    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    const [implement, fix] = runsOf(task.id);
    expect(implement).toMatchObject({
      kind: 'implement',
      modelRequested: 'gemini/flash',
      modelSource: 'auto',
    });
    expect(fix).toMatchObject({
      kind: 'integrate_fix',
      modelRequested: 'cx/quality',
      model: 'cx/quality',
      modelSource: 'auto',
    });
    expect(payloads(task.id, 'run.started').filter((p) => p.kind === 'integrate_fix')).toEqual([
      expect.objectContaining({ model: 'cx/quality', modelSource: 'auto' }),
    ]);
  });

  it('integrate_fix runs on the pinned agent', async () => {
    const report = (file: string) => ({ status: 'done', summary: 'done', changedFiles: [file] });
    const write = (file: string) => ({ writeFile: { path: file, content: 'x\n', via: 'direct' } });
    const h = start({
      agents: {
        alpha: {
          scenario: {
            prompts: [[write('src/S1.txt'), { result: report('src/S1.txt') }]],
          },
        },
        beta: {
          scenario: {
            prompts: [[write('src/fixed.txt'), { result: report('src/fixed.txt') }]],
          },
        },
      },
      plan: planOf([subtask('S1')]),
      verify: [check('src/S1.txt', 'src/fixed.txt')],
    });
    const task = await h.engine.taskService.createTask({
      title: 'Integrate',
      description: 'Do it',
      mode: 'step',
    });
    await h.engine.settled();
    store.tasks.update(task.id, { models: { integrate_fix: { agent: 'beta', model: 'f' } } });
    await h.engine.taskService.approvePlan(task.id, 1);
    await h.engine.settled();

    const fix = runsOf(task.id).find((r) => r.kind === 'integrate_fix');
    expect(fix?.agentId).toBe('beta');
  });

  describe('switching the model of an integrate_fix run', () => {
    const report = (file: string) => ({ status: 'done', summary: 'done', changedFiles: [file] });
    const write = (file: string) => ({ writeFile: { path: file, content: 'x\n', via: 'direct' } });
    /** Implements S1; the first integrate_fix leaves src/partial.txt and hits an upstream limit; the next fixes. */
    const switching = (maxIntegrationFixes?: number) =>
      start({
        agents: {
          alpha: {
            scenario: {
              models: ['gemini/flash', 'cx/q1', 'cx/q2'],
              prompts: [
                [write('src/S1.txt'), { result: report('src/S1.txt') }],
                [write('src/partial.txt'), { error: { message: 'rate limit exceeded (HTTP 429)' } }],
                [write('src/fixed.txt'), { result: report('src/fixed.txt') }],
              ],
            },
            stateful: 'alpha',
            modelTiers: {
              'gemini/flash': { tier: 'balanced', provider: 'google' },
              'cx/q1': { tier: 'quality', provider: 'openai' },
              'cx/q2': { tier: 'quality', provider: 'anthropic' },
            },
          },
        },
        plan: planOf([subtask('S1')]),
        verify: [check('src/S1.txt', 'src/fixed.txt')],
        ...(maxIntegrationFixes === undefined ? {} : { maxIntegrationFixes }),
      });

    it('keeps the failed run partial edits aside, so the next model run does not commit them', async () => {
      const h = switching();
      const task = await runTask(h);

      const fixes = runsOf(task.id).filter((r) => r.kind === 'integrate_fix');
      expect(fixes.map((r) => [r.modelRequested, r.state])).toEqual([
        ['cx/q1', 'failed'],
        ['cx/q2', 'succeeded'],
      ]);
      expect(payloads(task.id, 'run.started').filter((p) => p.kind === 'integrate_fix')[1]).toMatchObject({
        fallbackFrom: fixes[0]!.id,
      });
      expect(taskOf(task.id).state).toBe('awaiting_user_review');
      const committed = files(taskOf(task.id).integrationBranch);
      expect(committed).toContain('src/fixed.txt');
      expect(committed).not.toContain('src/partial.txt');
      expect(repo.git(['show', 'refs/orchestra/stash/' + fixes[0]!.id + ':src/partial.txt'])).toBe('x');
      expect(h.engine.selector.cooldownUntil('alpha', 'cx/q1')).toBeGreaterThan(Date.now());
    });

    it('does not switch when the failed run edits cannot be saved: the existing failure path takes over', async () => {
      const h = switching(1);
      const save = h.workspace.saveUncommitted.bind(h.workspace);
      let calls = 0;
      vi.spyOn(h.workspace, 'saveUncommitted').mockImplementation(async (...args) => {
        if (++calls === 1) throw new Error('disk full');
        return save(...args);
      });
      const task = await runTask(h);

      const fixes = runsOf(task.id).filter((r) => r.kind === 'integrate_fix');
      expect(fixes.map((r) => [r.modelRequested, r.state])).toEqual([['cx/q1', 'failed']]);
      expect(files(taskOf(task.id).integrationBranch)).not.toContain('src/partial.txt');
      expect(taskOf(task.id).state).toBe('awaiting_user_review');
      expect(taskOf(task.id).integration).toEqual({ verifyFailed: true });
    });

    it('integrate_fix on sole model X failing model_failed does not switch back to null/default and leaves switch budget intact', async () => {
      const report = (file: string) => ({ status: 'done', summary: 'done', changedFiles: [file] });
      const write = (file: string) => ({ writeFile: { path: file, content: 'x\n', via: 'direct' } });
      const h = start({
        agents: {
          impl: { scenario: { prompts: [[write('src/S1.txt'), { result: report('src/S1.txt') }]] } },
          alpha: {
            scenario: { models: ['X'], failModels: ['X'], prompts: [[{ say: 'never' }]] },
            model: 'X',
          },
        },
        implementers: ['alpha', 'impl'],
        plan: planOf([subtask('S1', { preferredAgent: 'impl' })]),
        verify: [check('src/S1.txt', 'src/fixed.txt')],
        maxIntegrationFixes: 1,
      });
      const task = await runTask(h);

      expect(taskOf(task.id).state).toBe('awaiting_user_review');
      expect(taskOf(task.id).integration).toEqual({ verifyFailed: true });
      const fixes = runsOf(task.id).filter((r) => r.kind === 'integrate_fix');
      expect(fixes).toHaveLength(1);
      expect(payloads(task.id, 'run.started').filter((p) => p.kind === 'integrate_fix')[0]).not.toHaveProperty(
        'fallbackFrom',
      );
      const key = { taskId: task.id, subtaskId: null, kind: 'integrate_fix' as const };
      expect(h.engine.selector.consumeSwitch(key)).toBe(true);
      expect(h.engine.selector.consumeSwitch(key)).toBe(true);
      expect(h.engine.selector.consumeSwitch(key)).toBe(true);
      expect(h.engine.selector.consumeSwitch(key)).toBe(false);
    });
  });
});

describe('continue a failed task (P4 spec §5.3 repair table)', () => {
  it('continue into integrating takes a new baseline, makes the integration worktree again and integrates', async () => {
    const intruder = path.join(repo.path, 'intruder.txt');
    // The first verify writes into the main repo, so the task fails from integrating; later ones do not.
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [verify('once', intruder), check('src/S1.txt')],
    });
    const task = await runTask(h);
    expect(taskOf(task.id)).toMatchObject({ state: 'failed', failedFrom: 'integrating' });
    expect(lastStateChange(task.id, 'failed')).toMatchObject({ reason: 'main_repo_modified' });
    const integration = h.workspace.worktreePath(task.id, 'integration');
    expect(existsSync(integration)).toBe(false);
    expect(h.verifyCalls).toHaveLength(2);

    await h.engine.continueTask(task.id, { confirmMainRepo: true });
    await h.engine.settled();

    expect(lastStateChange(task.id, 'integrating')).toMatchObject({ reason: 'user continue' });
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    expect(lastStateChange(task.id, 'awaiting_user_review')).toMatchObject({ reason: 'verification passed' });
    // Verified again in a new integration worktree; the intruder is part of the new baseline.
    expect(h.verifyCalls).toHaveLength(4);
    expect(h.verifyCalls.at(-1)?.cwd).toBe(integration);
    expect(existsSync(integration)).toBe(true);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(runsOf(task.id)).toHaveLength(1);
  });

  it('continue into awaiting_user_review only changes the state', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT } },
      plan: planOf([subtask('S1')]),
      verify: [check('src/S1.txt')],
    });
    const task = await runTask(h);
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    await h.engine.taskService.transitionTask(task.id, 'failed', 'plan_amend_failed: boom');
    await h.engine.settled();
    expect(taskOf(task.id)).toMatchObject({ state: 'failed', failedFrom: 'awaiting_user_review' });

    await h.engine.continueTask(task.id);
    await h.engine.settled();

    expect(lastStateChange(task.id, 'awaiting_user_review')).toMatchObject({
      reason: 'user continue',
      failedReason: 'plan_amend_failed: boom',
    });
    expect(taskOf(task.id).state).toBe('awaiting_user_review');
    // Neither verified nor run again: the user decides at the result review as before.
    expect(h.verifyCalls).toHaveLength(1);
    expect(runsOf(task.id)).toHaveLength(1);
    await h.engine.decideReview({ taskId: task.id, decision: 'keep_branch' });
    expect(taskOf(task.id).state).toBe('completed');
  });
});
