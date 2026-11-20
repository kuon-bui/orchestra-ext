import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import type {
  AgentConfigV1,
  AgentRole,
  ConfigV1,
  CoreEvent,
  ModelTier,
  PlanV1,
  ReviewV1,
  RunKind,
  RunRecord,
  SubtaskRecord,
  TaskRecord,
} from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMerge } from '../../test/helpers/engine-stubs.ts';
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
import { createTestLogger } from '../util/log.ts';
import type { TestLogger } from '../util/log.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { Engine } from './engine.ts';
import { effectiveVerdict } from './review-engine.ts';

// Every run spawns the mock agent (a real Node process).
vi.setConfig({ testTimeout: 60_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let engine: Engine | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-review-')));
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
  roles?: AgentRole[];
  maxConcurrent?: number;
  model?: string;
  modelTiers?: Record<string, { tier: ModelTier; provider?: string }>;
  modelByKind?: Partial<Record<RunKind, string>>;
  /** Shares one prompt counter across the agent's processes, so `prompts[n]` is its n-th run. */
  stateful?: boolean;
  /** Replaces the mock agent's executable (an agent that cannot be started). */
  command?: string;
  sessionModes?: AgentConfigV1['sessionModes'];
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
    roles: spec.roles ?? roles,
    maxConcurrent: spec.maxConcurrent ?? 2,
    model: spec.model,
    modelTiers: spec.modelTiers,
    modelByKind: spec.modelByKind,
    ...(spec.sessionModes ? { sessionModes: spec.sessionModes } : {}),
  };
}

const subtask = (key: string, dependsOn: string[] = []) => ({
  key,
  title: `Subtask ${key}`,
  description: `Write src/${key}.txt.`,
  paths: [`src/${key}.txt`],
  acceptance: [`src/${key}.txt exists`],
  dependsOn,
});

const planOf = (...subtasks: ReturnType<typeof subtask>[]): PlanV1 => ({ summary: 'test plan', subtasks });

/** An implementer that writes the subtask's file, in the first run and again (changed) in the next ones. */
const writes = (content: string) => [
  { writeFile: { path: 'src/{{subtaskKey}}.txt', content, via: 'direct' } },
  { result: { status: 'done', summary: 'done', changedFiles: ['src'] } },
];
const implementThenFix = { prompts: [writes('{{subtaskKey}} done\n'), writes('{{subtaskKey}} fixed\n')] };

const review = (verdict: ReviewV1['verdict'], extra: Partial<ReviewV1> = {}): ReviewV1 => ({
  verdict,
  summary: `${verdict} summary`,
  issues: [],
  acceptanceCheck: [{ criterion: 'the file exists', met: true }],
  ...extra,
});
const major = { severity: 'major', path: 'src/S1.txt', line: 1, message: 'The greeting is wrong.' } as const;
const reviewerSays = (...reviews: ReviewV1[]) => ({ prompts: reviews.map((r) => [{ result: r }]) });

type Harness = {
  engine: Engine;
  workspace: WorkspaceManager;
  logger: TestLogger;
  sleeps: number[];
  acquires: string[];
  releases: string[];
  /** ORCHESTRA_TASK.md of each worktree as it was when its changes were committed. */
  taskFilesAtCommit: string[];
  diffs: Array<{ base: string; head: string }>;
};

function start(opts: {
  agents: Record<string, AgentSpec>;
  implementers?: string[];
  reviewers: string[];
  plan: PlanV1;
  maxReviewRounds?: number;
  requireDifferentReviewer?: boolean;
  clock?: Clock;
}): Harness {
  const implementers = opts.implementers ?? ['alpha'];
  const config: ConfigV1 = {
    version: 1,
    agents: {
      planner: mockAgent('planner', { scenario: { prompts: [[{ result: opts.plan }]] } }, ['planner']),
      ...Object.fromEntries(
        Object.entries(opts.agents).map(([id, spec]) => [
          id,
          mockAgent(id, spec, implementers.includes(id) ? ['implementer'] : ['reviewer']),
        ]),
      ),
    },
    roles: { planner: 'planner', implementers, reviewers: opts.reviewers },
    orchestration: {
      mode: 'auto',
      maxParallelRuns: 3,
      maxReviewRounds: opts.maxReviewRounds ?? 2,
      ...(opts.requireDifferentReviewer === undefined
        ? {}
        : { requireDifferentReviewer: opts.requireDifferentReviewer }),
    },
    limits: {},
    git: { branchPrefix: 'orchestra/' },
  };
  const loaded: LoadedConfig = {
    config,
    errors: [],
    warnings: [],
    sources: [],
    untrustedAgents: [],
    untrustedVerify: false,
  };
  const bus = createEventBus();
  const logger = createTestLogger();
  const sleeps: number[] = [];
  const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  const taskFilesAtCommit: string[] = [];
  const commitAll = workspace.commitAll.bind(workspace);
  vi.spyOn(workspace, 'commitAll').mockImplementation((worktree, message) => {
    taskFilesAtCommit.push(readFileSync(path.join(worktree, 'ORCHESTRA_TASK.md'), 'utf8'));
    return commitAll(worktree, message);
  });
  const diffs: Harness['diffs'] = [];
  const diff = workspace.diff.bind(workspace);
  vi.spyOn(workspace, 'diff').mockImplementation((base, head, options) => {
    diffs.push({ base, head });
    return diff(base, head, options);
  });
  const clock = opts.clock ?? systemClock;
  const created = new Engine({
    store,
    bus,
    workspace,
    clock,
    configService: { get: () => loaded, onChange: () => () => {} },
    broker: createPermissionBroker({
      store,
      publisher: createEventPublisher(store, bus),
      clock,
      asker: async () => 'deny',
      logger,
    }),
    logger,
    integrator: fakeMerge,
    registryOptions: {
      probe: async () => ({ ready: true, installed: true, authenticated: 'unknown', detail: 'ok' }),
    },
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
  const acquires: string[] = [];
  const releases: string[] = [];
  const acquire = created.registry.acquire.bind(created.registry);
  vi.spyOn(created.registry, 'acquire').mockImplementation((id) => {
    const ok = acquire(id);
    if (ok) acquires.push(id);
    return ok;
  });
  const release = created.registry.release.bind(created.registry);
  vi.spyOn(created.registry, 'release').mockImplementation((id) => {
    releases.push(id);
    release(id);
  });
  created.start();
  engine = created;
  return { engine: created, workspace, logger, sleeps, acquires, releases, taskFilesAtCommit, diffs };
}

async function runTask(h: Harness): Promise<TaskRecord> {
  const task = await h.engine.taskService.createTask({
    title: 'Review test',
    description: 'Do the subtasks',
    mode: 'auto',
  });
  await h.engine.settled();
  return task;
}

const events = (taskId: string, type?: string): CoreEvent[] =>
  store.events.since(0, taskId).filter((e) => type === undefined || e.type === type);

const subtaskOf = (taskId: string, key: string): SubtaskRecord =>
  store.subtasks.listByTask(taskId).find((s) => s.key === key)!;

const runsOf = (taskId: string, key?: string): RunRecord[] => {
  const id = key === undefined ? undefined : subtaskOf(taskId, key).id;
  return store.runs
    .listByTask(taskId)
    .filter((r) => r.kind !== 'plan' && (id === undefined || r.subtaskId === id));
};

const kinds = (taskId: string, key?: string) => runsOf(taskId, key).map((r) => [r.kind, r.agentId, r.state]);

const statesOf = (taskId: string, key: string): string[] => {
  const id = subtaskOf(taskId, key).id;
  return events(taskId, 'subtask.state_changed')
    .map((e) => e.payload as { subtaskId: string; to: string })
    .filter((p) => p.subtaskId === id)
    .map((p) => p.to);
};

const lastReason = (taskId: string, to: string) =>
  (
    events(taskId, 'subtask.state_changed')
      .filter((e) => (e.payload as { to: string }).to === to)
      .at(-1)?.payload as { reason?: string } | undefined
  )?.reason;

const promptOf = (runId: string): string =>
  (readTranscript(repo.path, runId).find((r) => r.dir === 'in')?.data as { text: string }).text;

/** Every slot taken was given back exactly once, per agent. */
function expectSlotsBalanced(h: Harness): void {
  for (const id of h.engine.registry.ids()) {
    expect(
      h.releases.filter((r) => r === id),
      `releases of ${id}`,
    ).toHaveLength(h.acquires.filter((a) => a === id).length);
    expect(h.engine.registry.activeRuns(id)).toBe(0);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const reviewRunsActive = (taskId: string) =>
  runsOf(taskId).some((r) => r.kind === 'review' && r.state === 'running');

describe('effectiveVerdict', () => {
  it.each([
    ['approve', {}, 'approve'],
    ['approve', { issues: [{ severity: 'minor', message: 'm' }] }, 'approve'],
    ['approve', { issues: [{ severity: 'nit', message: 'm' }] }, 'approve'],
    ['approve', { issues: [{ severity: 'major', message: 'm' }] }, 'request_changes'],
    ['approve', { issues: [{ severity: 'blocker', message: 'm' }] }, 'request_changes'],
    ['approve', { acceptanceCheck: [{ criterion: 'c', met: false }] }, 'request_changes'],
    ['request_changes', {}, 'request_changes'],
    ['reject', {}, 'reject'],
    ['reject', { issues: [{ severity: 'blocker', message: 'm' }] }, 'reject'],
  ] as const)('%s with %j is %s', (verdict, extra, expected) => {
    expect(effectiveVerdict(review(verdict, extra as Partial<ReviewV1>))).toBe(expected);
  });
});

describe('review of an approved implementation', () => {
  it('has another agent review the diff read-only, stores the review and merges the subtask', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-approve' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(s1.state).toBe('merged');
    expect(statesOf(task.id, 'S1')).toEqual(['ready', 'in_progress', 'in_review', 'approved', 'merged']);
    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'rev', 'succeeded'],
    ]);
    const reviewRun = runsOf(task.id).find((r) => r.kind === 'review')!;
    const started = events(task.id, 'run.started').find((e) => e.runId === reviewRun.id);
    expect(started?.payload).toMatchObject({ kind: 'review', mode: 'read_only', agentId: 'rev' });

    const stored = store.reviews.listByTask(task.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ subtaskId: s1.id, runId: reviewRun.id, round: 0, verdict: 'approve' });
    expect(stored[0]!.body).toMatchObject({ verdict: 'approve', issues: [] });
    const [completed] = events(task.id, 'review.completed');
    expect(completed?.runId).toBe(reviewRun.id);
    expect(completed?.payload).toMatchObject({
      subtaskId: s1.id,
      key: 'S1',
      round: 0,
      verdict: 'approve',
      reviewerAgent: 'rev',
    });
    expect(completed?.payload).not.toHaveProperty('originalVerdict');
    expectSlotsBalanced(h);
  });

  it('diffs against the stored base commit and gives the reviewer the diff and the implementer report', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-approve' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1'), subtask('S2', ['S1'])),
    });
    const task = await runTask(h);
    const [s1, s2] = [subtaskOf(task.id, 'S1'), subtaskOf(task.id, 'S2')];

    // S2 was made from the integration tip that already holds S1; a task-wide base would show S1 as well.
    expect(s1.baseCommit).toBe(task.baseCommit);
    expect(s2.baseCommit).not.toBe(task.baseCommit);
    expect(h.diffs).toEqual([
      { base: s1.baseCommit, head: s1.headCommit },
      { base: s2.baseCommit, head: s2.headCommit },
    ]);
    const patch = readFileSync(path.join(s2.worktreePath!, 'ORCHESTRA_DIFF.patch'), 'utf8');
    expect(patch).toContain('+++ b/src/S2.txt');
    expect(patch).not.toContain('src/S1.txt');
    const taskFile = readFileSync(path.join(s2.worktreePath!, 'ORCHESTRA_TASK.md'), 'utf8');
    expect(taskFile).toContain('kind: review');
    expect(taskFile).toContain("## Implementer's report (done)");
    expect(taskFile).toContain('Wrote the subtask');
    expect(taskFile).toContain('- src/S2.txt exists');
    expect(repo.git(['status', '--porcelain'], s2.worktreePath!)).toBe('');
  });
});

describe('verdict the core applies', () => {
  const unmetAcceptance = review('approve', { acceptanceCheck: [{ criterion: 'c', met: false }] });
  it.each([
    ['a blocker issue', 'review-approve-with-blocker-issue', 'approve'],
    ['a major issue', reviewerSays(review('approve', { issues: [major] })), 'approve'],
    ['an unmet acceptance criterion', reviewerSays(unmetAcceptance), 'approve'],
  ])('turns an approve with %s into request_changes and keeps the original', async (_why, scenario, orig) => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
      maxReviewRounds: 0,
    });
    const task = await runTask(h);

    const [stored] = store.reviews.listByTask(task.id);
    expect(stored).toMatchObject({ round: 0, verdict: 'request_changes' });
    expect(stored!.body.verdict).toBe(orig);
    expect(events(task.id, 'review.completed')[0]?.payload).toMatchObject({
      verdict: 'request_changes',
      originalVerdict: 'approve',
    });
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'blocked')).toBe('review_rounds_exhausted');
    expectSlotsBalanced(h);
  });
});

describe('fix rounds', () => {
  it('sends the issues to the same implementer in the same worktree, then reviews again and merges', async () => {
    const h = start({
      agents: {
        alpha: { scenario: implementThenFix, stateful: true },
        rev: {
          scenario: reviewerSays(review('approve', { issues: [major] }), review('approve')),
          stateful: true,
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(s1).toMatchObject({ state: 'merged', reviewRound: 1, assignedAgent: 'alpha' });
    expect(statesOf(task.id, 'S1')).toEqual([
      'ready',
      'in_progress',
      'in_review',
      'changes_requested',
      'in_progress',
      'in_review',
      'approved',
      'merged',
    ]);
    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'rev', 'succeeded'],
      ['fix', 'alpha', 'succeeded'],
      ['review', 'rev', 'succeeded'],
    ]);
    expect(store.reviews.listByTask(task.id).map((r) => [r.round, r.verdict])).toEqual([
      [0, 'request_changes'],
      [1, 'approve'],
    ]);
    // One worktree for the subtask's whole life, and its diff base stays where it started.
    expect(s1.baseCommit).toBe(task.baseCommit);
    expect(existsSync(s1.worktreePath!)).toBe(true);
    expect(repo.git(['show', `${s1.branch}:src/S1.txt`])).toBe('S1 fixed');
    expect(repo.git(['rev-list', '--count', `${task.baseCommit}..${s1.branch}`])).toBe('2');

    const fixRun = runsOf(task.id).find((r) => r.kind === 'fix')!;
    expect(promptOf(fixRun.id)).toContain('You are fixing that subtask');
    // The fix's task file (read when its changes were committed) names the issues and the verdict applied.
    const fixTaskFile = h.taskFilesAtCommit[1]!;
    expect(fixTaskFile).toContain('kind: fix');
    expect(fixTaskFile).toContain('round: 1');
    expect(fixTaskFile).toContain('Verdict: request_changes. approve summary');
    expect(fixTaskFile).toContain('[major] `src/S1.txt:1` The greeting is wrong.');
    expect(h.acquires.filter((a) => a === 'alpha')).toHaveLength(2);
    expect(h.acquires.filter((a) => a === 'rev')).toHaveLength(2);
    expectSlotsBalanced(h);
  });

  it('blocks the subtask once the rounds are used up, after one review and maxReviewRounds fixes', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-request-changes' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
      maxReviewRounds: 2,
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(kinds(task.id).map(([kind]) => kind)).toEqual([
      'implement',
      'review',
      'fix',
      'review',
      'fix',
      'review',
    ]);
    expect(s1).toMatchObject({ state: 'blocked', reviewRound: 2 });
    expect(lastReason(task.id, 'blocked')).toBe('review_rounds_exhausted');
    expect(store.reviews.listByTask(task.id).map((r) => [r.round, r.verdict])).toEqual([
      [0, 'request_changes'],
      [1, 'request_changes'],
      [2, 'request_changes'],
    ]);
    expect(store.tasks.get(task.id)?.state).toBe('running');
    expectSlotsBalanced(h);
  });

  it('does not fix when no round is allowed', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-request-changes' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
      maxReviewRounds: 0,
    });
    const task = await runTask(h);
    expect(kinds(task.id).map(([kind]) => kind)).toEqual(['implement', 'review']);
    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'blocked', reviewRound: 0 });
  });

  it('blocks on a reject without a fix', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-reject' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(kinds(task.id).map(([kind]) => kind)).toEqual(['implement', 'review']);
    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'blocked', reviewRound: 0 });
    expect(lastReason(task.id, 'blocked')).toBe('review_rejected');
    expect(store.reviews.listByTask(task.id)[0]).toMatchObject({ verdict: 'reject' });
    expectSlotsBalanced(h);
  });

  it('waits for a busy implementer to have a slot before it fixes', async () => {
    const slow = [{ sleep: 2500 }, ...writes('{{subtaskKey}} done\n')];
    const h = start({
      agents: {
        // One slot: S2's implement run occupies it while S1's review asks for changes.
        alpha: {
          scenario: { prompts: [writes('{{subtaskKey}} done\n'), slow] },
          stateful: true,
          maxConcurrent: 1,
        },
        rev: {
          scenario: reviewerSays(
            review('request_changes', { issues: [major] }),
            review('approve'),
            review('approve'),
          ),
          stateful: true,
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1'), subtask('S2')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1')).toMatchObject({ state: 'merged', reviewRound: 1 });
    expect(subtaskOf(task.id, 'S2').state).toBe('merged');
    expect(h.sleeps).toContain(250);
    const order = events(task.id).filter((e) => e.type === 'run.started' || e.type === 'run.ended');
    const s2Implement = runsOf(task.id, 'S2').find((r) => r.kind === 'implement')!;
    const s1Fix = runsOf(task.id, 'S1').find((r) => r.kind === 'fix')!;
    const at = (type: string, runId: string) => order.findIndex((e) => e.type === type && e.runId === runId);
    expect(at('run.started', s1Fix.id)).toBeGreaterThan(at('run.ended', s2Implement.id));
    expectSlotsBalanced(h);
  });
});

describe('read-only reviews', () => {
  it('discards what the reviewer changed and warns', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-modifies-files' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(s1.state).toBe('merged');
    expect(readFileSync(path.join(s1.worktreePath!, 'src/S1.txt'), 'utf8')).toBe('S1 done\n');
    expect(existsSync(path.join(s1.worktreePath!, 'src/reviewer-note.txt'))).toBe(false);
    expect(repo.git(['status', '--porcelain'], s1.worktreePath!)).toBe('');
    expect(repo.git(['rev-parse', s1.branch!])).toBe(s1.headCommit);
    expect(repo.git(['ls-tree', '-r', '--name-only', `orchestra/${task.id}`])).not.toContain('reviewer-note');
    expect(repo.git(['show', `orchestra/${task.id}:src/S1.txt`])).toBe('S1 done');
    const warning = h.logger.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => String(l.msg).includes('the reviewer changed the worktree'));
    expect(warning).toMatchObject({ level: 'warn', reviewer: 'rev', subtaskId: s1.id });
    expect(String(warning?.status)).toContain('src/S1.txt');
    expectSlotsBalanced(h);
  });

  it('removes a nested repository the reviewer planted, so that nothing of it reaches the subtask branch', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-plants-nested-repo' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(s1.state).toBe('merged');
    expect(existsSync(path.join(s1.worktreePath!, 'nested'))).toBe(false);
    expect(repo.git(['status', '--porcelain'], s1.worktreePath!)).toBe('');
    expect(repo.git(['ls-tree', '-r', '--name-only', `orchestra/${task.id}`])).not.toContain('nested');
    expect(repo.git(['ls-tree', `orchestra/${task.id}`])).not.toContain('nested');
    expectSlotsBalanced(h);
  });

  it('resets a commit the reviewer made (the mock agent cannot run git: it is made as the run ends)', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'review-approve' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const startRun = h.engine.runManager.start.bind(h.engine.runManager);
    vi.spyOn(h.engine.runManager, 'start').mockImplementation((input) => {
      const handle = startRun(input);
      if (input.kind !== 'review') return handle;
      return {
        runId: handle.runId,
        done: handle.done.then((outcome) => {
          writeFileSync(path.join(input.cwd, 'src/reviewer-commit.txt'), 'committed\n');
          repo.git(['add', '-A'], input.cwd);
          repo.git(
            [
              '-c',
              'user.name=rev',
              '-c',
              'user.email=rev@example.com',
              'commit',
              '-q',
              '-m',
              'reviewer commit',
            ],
            input.cwd,
          );
          return outcome;
        }),
      };
    });
    const task = await runTask(h);
    const s1 = subtaskOf(task.id, 'S1');

    expect(s1.state).toBe('merged');
    expect(repo.git(['rev-parse', s1.branch!])).toBe(s1.headCommit);
    expect(repo.git(['log', '--format=%s', `${task.baseCommit}..${s1.branch}`])).not.toContain(
      'reviewer commit',
    );
    expect(repo.git(['ls-tree', '-r', '--name-only', s1.branch!])).not.toContain('reviewer-commit.txt');
    expect(repo.git(['status', '--porcelain'], s1.worktreePath!)).toBe('');
    expect(h.logger.lines.some((l) => l.includes('the reviewer changed the worktree'))).toBe(true);
    expectSlotsBalanced(h);
  });

  it('fails the review closed when the worktree cannot be restored: next reviewer, then blocked', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev1: { scenario: 'review-modifies-files' },
        rev2: { scenario: 'review-modifies-files' },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    vi.spyOn(h.workspace, 'discardChanges').mockRejectedValue(new Error('stuck'));
    const task = await runTask(h);

    expect(store.reviews.listByTask(task.id)).toEqual([]);
    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'rev1', 'rev2']);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'blocked')).toBe('no_reviewer');
    expect(
      h.logger.lines.some((l) => (JSON.parse(l) as { msg: string }).msg.includes('could not restore')),
    ).toBe(true);
    expectSlotsBalanced(h);
  });
});

describe('choice of the reviewer', () => {
  it('never takes the implementer when a different reviewer is required', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer', 'reviewer'] },
        rev: { scenario: 'review-approve' },
      },
      reviewers: ['alpha', 'rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'rev', 'succeeded'],
    ]);
  });

  it('blocks with no_reviewer when only the implementer qualifies and a different one is required', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT, roles: ['implementer', 'reviewer'] } },
      reviewers: ['alpha'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    expect(kinds(task.id)).toEqual([['implement', 'alpha', 'succeeded']]);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'blocked')).toBe('no_reviewer');
    expectSlotsBalanced(h);
  });

  it('may take the implementer when that is allowed', async () => {
    const h = start({
      agents: {
        alpha: {
          scenario: { prompts: [writes('{{subtaskKey}} done\n'), [{ result: review('approve') }]] },
          roles: ['implementer', 'reviewer'],
          stateful: true,
        },
      },
      reviewers: ['alpha'],
      plan: planOf(subtask('S1')),
      requireDifferentReviewer: false,
    });
    const task = await runTask(h);
    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'alpha', 'succeeded'],
    ]);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });

  it('asks the next reviewer once when the first one crashes', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev1: { scenario: 'crash' },
        rev2: { scenario: 'review-approve' },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'rev1', 'failed'],
      ['review', 'rev2', 'succeeded'],
    ]);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(store.reviews.listByTask(task.id)).toHaveLength(1);
    expect(h.acquires.filter((a) => a.startsWith('rev'))).toEqual(['rev1', 'rev2']);
    expectSlotsBalanced(h);
  });

  it('blocks with no_reviewer when the only reviewer crashes', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev1: { scenario: 'crash' } },
      reviewers: ['rev1'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(kinds(task.id)).toEqual([
      ['implement', 'alpha', 'succeeded'],
      ['review', 'rev1', 'failed'],
    ]);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'blocked')).toBe('no_reviewer');
    expect(events(task.id, 'review.completed')).toHaveLength(0);
    expectSlotsBalanced(h);
  });

  it('tries no more than two reviewers', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev1: { scenario: 'crash' },
        rev2: { scenario: 'crash' },
        rev3: { scenario: 'review-approve' },
      },
      reviewers: ['rev1', 'rev2', 'rev3'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(runsOf(task.id).map((r) => r.agentId)).toEqual(['alpha', 'rev1', 'rev2']);
    expect(lastReason(task.id, 'blocked')).toBe('no_reviewer');
    expectSlotsBalanced(h);
  });

  it('marks a reviewer that cannot be started as unavailable and uses the next one', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev1: { scenario: 'review-approve', command: 'orchestra-no-such-command' },
        rev2: { scenario: 'review-approve' },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(kinds(task.id).map(([kind, agent]) => `${kind}:${agent}`)).toEqual([
      'implement:alpha',
      'review:rev1',
      'review:rev2',
    ]);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(h.engine.registry.isHealthy('rev1')).toBe(false);
    expectSlotsBalanced(h);
  });

  it('review run receives model and modelSource from the selector', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev: {
          scenario: {
            models: ['cx/gpt-6-luna'],
            prompts: [[{ result: review('approve') }]],
          },
          roles: ['reviewer'],
          modelTiers: { 'cx/gpt-6-luna': { tier: 'quality', provider: 'openai' } },
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    const reviewRun = runsOf(task.id).find((r) => r.kind === 'review');
    expect(reviewRun).toBeDefined();
    expect(reviewRun?.model).toBe('cx/gpt-6-luna');
    expect(reviewRun?.modelSource).toBe('auto');
  });

  it('no reviewer pair left → subtask blocked no_reviewer with tried pairs in the payload', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev1: { scenario: 'crash', roles: ['reviewer'] },
      },
      reviewers: ['rev1'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    const blockedEvent = events(task.id, 'subtask.state_changed').find(
      (e) => (e.payload as { to?: string })?.to === 'blocked',
    );
    expect(blockedEvent).toBeDefined();
    expect(blockedEvent?.payload).toMatchObject({
      reason: 'no_reviewer',
      tried: [{ agentId: 'rev1', model: null }],
    });
  });
});

describe('model failures of a review', () => {
  const balanced = (...models: string[]) =>
    Object.fromEntries(models.map((m) => [m, { tier: 'balanced', provider: 'openai' }])) as Record<
      string,
      { tier: ModelTier; provider: string }
    >;
  const reviewerOn = (models: string[], failModels: string[]) => ({
    scenario: { models, failModels, prompts: [[{ result: review('approve') }]] },
    roles: ['reviewer'] as AgentRole[],
    modelTiers: balanced(...models),
  });
  const startedOf = (taskId: string, runId: string) =>
    events(taskId, 'run.started').find((e) => e.runId === runId)?.payload as Record<string, unknown>;

  it('asks the same reviewer agent again on another model, with fallbackFrom', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev1: reviewerOn(['cx/bad', 'gemini/ok'], ['cx/bad']),
        rev2: { scenario: 'review-approve', roles: ['reviewer'] },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const reviews = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(reviews.map((r) => [r.agentId, r.modelRequested, r.state])).toEqual([
      ['rev1', 'cx/bad', 'failed'],
      ['rev1', 'gemini/ok', 'succeeded'],
    ]);
    expect(startedOf(task.id, reviews[0]!.id)).not.toHaveProperty('fallbackFrom');
    expect(startedOf(task.id, reviews[1]!.id)).toMatchObject({
      fallbackFrom: reviews[0]!.id,
      modelSource: 'auto',
    });
    expect(h.engine.selector.cooldownUntil('rev1', 'cx/bad')).toBeGreaterThan(Date.now());
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });

  it('moves on to the next reviewer pair once the switches of the review are used up', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev1: reviewerOn(['b/1', 'b/2', 'b/3', 'b/4', 'b/5'], ['b/1', 'b/2', 'b/3', 'b/4']),
      },
      reviewers: ['rev1'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    // Three switches, so four models in a row; the fourth failure makes the next pair (b/5) a new attempt.
    expect(runsOf(task.id).map((r) => [r.agentId, r.modelRequested])).toEqual([
      ['alpha', undefined],
      ['rev1', 'b/1'],
      ['rev1', 'b/2'],
      ['rev1', 'b/3'],
      ['rev1', 'b/4'],
      ['rev1', 'b/5'],
    ]);
    const reviews = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(startedOf(task.id, reviews[3]!.id)).toMatchObject({ fallbackFrom: reviews[2]!.id });
    expect(startedOf(task.id, reviews[4]!.id)).not.toHaveProperty('fallbackFrom');
    // The fourth failure had no switch left and still cooled its pair down.
    expect(h.engine.selector.cooldownUntil('rev1', 'b/4')).toBeGreaterThan(Date.now());
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });

  it('a failed non-tiered reviewer hands over to the next reviewer instead of running again', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        codex: {
          scenario: { models: ['gpt-5'], prompts: [[{ exit: 3 }]] },
          roles: ['reviewer'],
          model: 'gpt-5',
        },
        claude: { scenario: 'review-approve', roles: ['reviewer'] },
      },
      reviewers: ['codex', 'claude'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const reviews = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(reviews.map((r) => r.agentId)).toEqual(['codex', 'claude']);
    expect(reviews.filter((r) => r.agentId === 'codex')).toHaveLength(1);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });
});

describe('invalid reviews', () => {
  it('corrects a review that fails the schema once, on the same reviewer and slot', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev: { scenario: 'review-bad-schema-then-ok', stateful: true },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const reviews = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(reviews.map((r) => [r.agentId, r.state])).toEqual([
      ['rev', 'succeeded'],
      ['rev', 'succeeded'],
    ]);
    expect(promptOf(reviews[0]!.id)).not.toContain('does not conform');
    expect(promptOf(reviews[1]!.id)).toContain('does not conform to orchestra/review.v1');
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(store.reviews.listByTask(task.id)).toHaveLength(1);
    expect(store.reviews.listByTask(task.id)[0]?.runId).toBe(reviews[1]!.id);
    expect(h.acquires.filter((a) => a === 'rev')).toHaveLength(1);
    expectSlotsBalanced(h);
  });

  it('asks a reviewer whose turn ends with no review at all once more, in the same session', async () => {
    // agy as a reviewer: a command refused by the read-only policy ended its turn with no text.
    const silentThenReview = {
      prompts: [[{ say: 'I read the diff and tried to run the tests.', channel: 'thought' }], [{ result: review('approve') }]],
    };
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: silentThenReview } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    const reviews = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(reviews.map((r) => [r.agentId, r.state])).toEqual([['rev', 'succeeded']]);
    const prompts = readTranscript(repo.path, reviews[0]!.id)
      .filter((r) => r.dir === 'in')
      .map((r) => (r.data as { text: string }).text);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Your turn ended without the result');
    expect(prompts[1]).toContain('orchestra/review.v1');
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(store.reviews.listByTask(task.id)[0]?.runId).toBe(reviews[0]!.id);
    expectSlotsBalanced(h);
  });

  it('gives up on a reviewer whose review is invalid twice', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: 'bad-schema' } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(runsOf(task.id).filter((r) => r.kind === 'review')).toHaveLength(2);
    expect(subtaskOf(task.id, 'S1').state).toBe('blocked');
    expect(lastReason(task.id, 'blocked')).toBe('no_reviewer');
    expectSlotsBalanced(h);
  });
});

describe('a task that stops mid-review', () => {
  const slowApprove = (ms: number) => ({ prompts: [[{ sleep: ms }, { result: review('approve') }]] });

  it('keeps the verdict of a review that ends after a pause, merges nothing, and merges after the resume', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: slowApprove(1500) } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const created = await h.engine.taskService.createTask({ title: 'T', description: 'D', mode: 'auto' });
    await waitFor(() => reviewRunsActive(created.id));
    await h.engine.taskService.transitionTask(created.id, 'paused', 'test');
    await h.engine.settled();

    expect(subtaskOf(created.id, 'S1').state).toBe('approved');
    expect(store.reviews.listByTask(created.id)).toHaveLength(1);
    expect(runsOf(created.id)).toHaveLength(2);
    expectSlotsBalanced(h);

    await h.engine.taskService.transitionTask(created.id, 'running', 'test');
    await h.engine.settled();
    expect(subtaskOf(created.id, 'S1').state).toBe('merged');
    expect(runsOf(created.id)).toHaveLength(2);
    expectSlotsBalanced(h);
  });

  it('starts no second reviewer after a pause, and reviews again from the start after the resume', async () => {
    const crashSlowly = { prompts: [[{ sleep: 800 }, { exit: 3 }]] };
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev1: { scenario: crashSlowly },
        rev2: { scenario: 'review-approve' },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const created = await h.engine.taskService.createTask({ title: 'T', description: 'D', mode: 'auto' });
    await waitFor(() => reviewRunsActive(created.id));
    await h.engine.taskService.transitionTask(created.id, 'paused', 'test');
    await h.engine.settled();

    expect(runsOf(created.id).map((r) => r.agentId)).toEqual(['alpha', 'rev1']);
    expect(subtaskOf(created.id, 'S1').state).toBe('in_review');
    expectSlotsBalanced(h);

    await h.engine.taskService.transitionTask(created.id, 'running', 'test');
    await h.engine.settled();
    expect(subtaskOf(created.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });

  it('reviews again after a budget pause cut the review short and the resume came before the review noticed', async () => {
    // First review run hangs until the budget pause cancels it; the one after the resume approves at once.
    const slowThenApprove = { prompts: [[{ sleep: 30_000 }, { result: review('approve') }], [{ result: review('approve') }]] };
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: slowThenApprove, stateful: true } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const created = await h.engine.taskService.createTask({ title: 'T', description: 'D', mode: 'auto' });
    await waitFor(() => reviewRunsActive(created.id));
    await h.engine.taskService.transitionTask(created.id, 'paused', 'budget_exceeded: usd', { metric: 'usd' });
    // The user resumes straight away, while the cancelled review run is still winding down.
    await h.engine.taskService.transitionTask(created.id, 'running', 'resumed');
    await h.engine.settled();

    expect(subtaskOf(created.id, 'S1').state).toBe('merged');
    expectSlotsBalanced(h);
  });

  it('stops quietly when the task is cancelled: no review, no failed subtask, the slot is back', async () => {
    const h = start({
      agents: { alpha: { scenario: IMPLEMENT }, rev: { scenario: slowApprove(30_000) } },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const created = await h.engine.taskService.createTask({ title: 'T', description: 'D', mode: 'auto' });
    await waitFor(() => reviewRunsActive(created.id));
    await h.engine.taskService.transitionTask(created.id, 'cancelled', 'test');
    await h.engine.settled();

    expect(runsOf(created.id).map((r) => [r.kind, r.state])).toEqual([
      ['implement', 'succeeded'],
      ['review', 'cancelled'],
    ]);
    expect(store.reviews.listByTask(created.id)).toHaveLength(0);
    expect(subtaskOf(created.id, 'S1').state).toBe('in_review');
    expectSlotsBalanced(h);
  });

  it('a tiered reviewer that failed on its default model is tried again on a tier model', async () => {
    let offset = 0;
    const clock = {
      now: () => Date.now() + offset,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
    };
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev: {
          scenario: {
            models: ['m1'],
            // Invalid reviews with JSON in them: a turn with no JSON at all gets a follow-up in the same session.
            prompts: [
              [{ resultInText: { bad: 'review 1' } }],
              [{ resultInText: { bad: 'review 2' } }],
              [{ result: review('approve') }],
            ],
          },
          stateful: true,
          modelTiers: { m1: { tier: 'quality', provider: 'openai' } },
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
      clock,
    });
    h.engine.selector.coolDown('rev', 'm1');

    let reviewRuns = 0;
    const bus = (h.engine as unknown as { options: { bus: { on: (type: string, fn: (e: CoreEvent) => void) => void } } })
      .options.bus;
    bus.on('run.ended', (e) => {
      const run = store.runs.get(e.runId!);
      if (run?.kind === 'review') {
        reviewRuns++;
        if (reviewRuns === 2) {
          offset = 1_000_000;
        }
      }
    });

    const task = await runTask(h);
    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    const runs = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(runs.map((r) => [r.agentId, r.modelRequested, r.state])).toEqual([
      ['rev', undefined, 'succeeded'],
      ['rev', undefined, 'succeeded'],
      ['rev', 'm1', 'succeeded'],
    ]);
    expectSlotsBalanced(h);
  });

  it('reviewer with sole model X failing model_failed does not decrement switch budget and moves to next reviewer', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev1: {
          scenario: { models: ['X'], failModels: ['X'], prompts: [[{ result: review('approve') }]] },
          roles: ['reviewer'],
          model: 'X',
        },
        rev2: { scenario: 'review-approve', roles: ['reviewer'] },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(runsOf(task.id).filter((r) => r.kind === 'review').map((r) => r.agentId)).toEqual(['rev1', 'rev2']);
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'review' as const };
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(false);
    expectSlotsBalanced(h);
  });

  it('reviewer running null while default X cooled down switches to Y on model_failed and consumes 1 switch', async () => {
    let offset = 0;
    const clock = {
      now: () => Date.now() + offset,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
    };
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev: {
          scenario: {
            models: ['X', 'Y'],
            prompts: [[{ error: { message: 'rate limit exceeded (429)' } }], [{ result: review('approve') }]],
          },
          stateful: true,
          roles: ['reviewer'],
          model: 'X',
          modelTiers: {
            X: { tier: 'balanced', provider: 'p' },
            Y: { tier: 'balanced', provider: 'q' },
          },
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
      clock,
    });
    h.engine.selector.coolDown('rev', 'X');
    h.engine.selector.coolDown('rev', 'Y');
    const bus = (h.engine as unknown as { options: { bus: { on: (type: string, fn: (e: CoreEvent) => void) => void } } })
      .options.bus;
    bus.on('run.started', (e) => {
      const run = store.runs.get(e.runId!);
      if (run?.kind === 'review') {
        offset = 1_000_000;
      }
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    const revs = runsOf(task.id).filter((r) => r.kind === 'review');
    expect(revs.map((r) => [r.modelRequested, r.state])).toEqual([
      [undefined, 'failed'],
      ['Y', 'succeeded'],
    ]);
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'review' as const };
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(false);
    expectSlotsBalanced(h);
  });

  it('reviewer with no configured model and null runs.model failing rate_limited does not loop on null and preserves switch budget', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT, roles: ['implementer'] },
        rev1: {
          scenario: { prompts: [[{ error: { message: '429 rate limit' } }]] },
          roles: ['reviewer'],
        },
        rev2: { scenario: 'review-approve', roles: ['reviewer'] },
      },
      reviewers: ['rev1', 'rev2'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    expect(runsOf(task.id).filter((r) => r.kind === 'review').map((r) => r.agentId)).toEqual(['rev1', 'rev2']);
    const key = { taskId: task.id, subtaskId: subtaskOf(task.id, 'S1').id, kind: 'review' as const };
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(true);
    expect(h.engine.selector.consumeSwitch(key)).toBe(false);
    expectSlotsBalanced(h);
  });

  it('read_only reviewer with sessionModes gets fs_write rejected, falls back to resultInText, and records permission_requests', async () => {
    const h = start({
      agents: {
        alpha: { scenario: IMPLEMENT },
        rev: {
          scenario: {
            modes: ['read-only', 'workspace-write', 'agent'],
            defaultMode: 'agent',
            prompts: [
              [
                {
                  writeFile: {
                    path: 'ORCHESTRA_RESULT.json',
                    content: JSON.stringify(review('approve')),
                    via: 'acp',
                    onDeny: 'continue',
                  },
                },
                { resultInText: review('approve') },
              ],
            ],
          },
          sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
        },
      },
      reviewers: ['rev'],
      plan: planOf(subtask('S1')),
    });
    const task = await runTask(h);

    expect(subtaskOf(task.id, 'S1').state).toBe('merged');
    const perms = store.permissions.listByTask(task.id);
    expect(perms).toContainEqual(
      expect.objectContaining({
        tool: 'fs_write',
        decision: 'reject',
        decidedBy: 'policy',
      }),
    );
    const revRun = runsOf(task.id).find((r) => r.kind === 'review')!;
    const transcript = readTranscript(repo.path, revRun.id);
    expect(
      transcript.some(
        (rec) =>
          rec.dir === 'event' &&
          typeof (rec.data as { line?: string }).line === 'string' &&
          (rec.data as { line: string }).line.includes('"method":"session/set_config_option"') &&
          (rec.data as { line: string }).line.includes('"value":"read-only"'),
      ),
    ).toBe(true);
    expectSlotsBalanced(h);
  });
});
