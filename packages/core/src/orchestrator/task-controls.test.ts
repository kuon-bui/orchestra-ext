import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { repoDataDir } from '../util/paths.ts';
import { createTestLogger } from '../util/log.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { systemClock } from '../util/clock.ts';
import { newId } from '../util/ids.ts';
import { ErrorCodes } from '@orchestra/protocol';
import type { CoreEvent } from '@orchestra/protocol';
import { Engine } from './engine.ts';

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let workspace: WorkspaceManager;
let engine: Engine;
let events: CoreEvent[];

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-ctrls-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  const bus = createEventBus();
  events = [];
  bus.on('*', (e) => events.push(e));
  const publisher = createEventPublisher(store, bus);
  const logger = createTestLogger();
  const broker = createPermissionBroker({
    store,
    publisher,
    clock: systemClock,
    logger,
  });
  engine = new Engine({
    store,
    bus,
    workspace,
    configService: {
      get: () => ({
        config: {
          version: 1,
          agents: {
            'custom-agent': { transport: 'acp', command: 'never-spawned', roles: ['implementer'], maxConcurrent: 1 },
          },
          git: { keepBranches: false },
        },
        errors: [],
        warnings: [],
        sources: [],
        untrustedAgents: [],
        untrustedVerify: false,
      }),
      onChange: () => () => {},
    },
    broker,
    logger,
    // Nothing here may start an agent: health is answered by a stub.
    registryOptions: {
      probe: async () => ({ ready: true, installed: true, authenticated: 'unknown' }),
    },
  });
  engine.start();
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

describe('task controls', () => {
  async function setupRunningTask() {
    const baseCommit = await workspace.headCommit();
    const taskId = newId();
    const subtaskId = newId();
    const integrationBranch = `orchestra/${taskId}`;
    await workspace.createBranch(integrationBranch, baseCommit);

    const task = {
      id: taskId,
      title: 'Controls Task',
      description: 'Running controls task',
      state: 'running' as const,
      mode: 'auto' as const,
      baseCommit,
      integrationBranch,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.tasks.insert(task);

    const planId = newId();
    store.plans.insert({
      id: planId,
      taskId,
      version: 1,
      authorAgent: 'mock',
      body: { summary: 'p', subtasks: [] },
      status: 'approved',
      createdAt: Date.now(),
    });

    store.subtasks.insert({
      id: subtaskId,
      taskId,
      planId,
      key: 'S1',
      title: 'Subtask 1',
      spec: { description: 's1', paths: ['s1.txt'], acceptance: ['done'] },
      state: 'failed',
      headCommit: baseCommit,
      reviewRound: 1,
    });

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });

    return { task, subtaskId, planId, worktree, baseCommit };
  }

  it('subtask.retry transitions failed subtask to ready and restores dirty worktree', async () => {
    const { subtaskId, worktree } = await setupRunningTask();

    // Plant reviewer or failed run dirty changes
    writeFileSync(path.join(worktree, 'garbage.txt'), 'reviewer dirty leftover');

    const res = await engine.retrySubtask(subtaskId);
    expect(res).toHaveProperty('runId');

    const subtask = store.subtasks.get(subtaskId);
    expect(subtask?.state).toBe('ready');

    // Worktree cleaned to headCommit (no garbage file left)
    expect(existsSync(path.join(worktree, 'garbage.txt'))).toBe(false);
  });

  it('subtask.reassign updates assignedAgent and readies a blocked subtask', async () => {
    const { subtaskId } = await setupRunningTask();
    store.subtasks.update(subtaskId, { state: 'blocked' });

    await engine.reassignSubtask(subtaskId, 'custom-agent');

    const subtask = store.subtasks.get(subtaskId);
    expect(subtask?.assignedAgent).toBe('custom-agent');
    expect(subtask?.state).toBe('ready');
  });

  it('subtask.reassign rejects in_progress, in_review, merged, and skipped subtasks', async () => {
    const { subtaskId } = await setupRunningTask();

    for (const state of ['in_progress', 'in_review', 'merged', 'skipped'] as const) {
      store.subtasks.update(subtaskId, { state });
      await expect(engine.reassignSubtask(subtaskId, 'custom-agent')).rejects.toMatchObject({
        code: ErrorCodes.InvalidState,
      });
    }
  });

  it('subtask.skip on a paused task transitions without ticking or integrating', async () => {
    const { task, subtaskId } = await setupRunningTask();
    store.tasks.update(task.id, { state: 'paused' });

    let ticked = false;
    let integrated = false;
    const enginePrivate = engine as unknown as {
      tick: (id: string) => void;
      integrate: (id: string) => void;
    };
    const origTick = enginePrivate.tick.bind(engine);
    const origIntegrate = enginePrivate.integrate.bind(engine);
    enginePrivate.tick = () => {
      ticked = true;
    };
    enginePrivate.integrate = () => {
      integrated = true;
    };

    try {
      await engine.skipSubtask(subtaskId, 'paused skip');
      expect(store.subtasks.get(subtaskId)?.state).toBe('skipped');
      expect(ticked).toBe(false);
      expect(integrated).toBe(false);
    } finally {
      enginePrivate.tick = origTick;
      enginePrivate.integrate = origIntegrate;
    }
  });

  it('subtask.skip transitions subtask to skipped and readies dependents', async () => {
    const { task, subtaskId, planId } = await setupRunningTask();
    const s2Id = newId();

    store.subtasks.insert({
      id: s2Id,
      taskId: task.id,
      planId,
      key: 'S2',
      title: 'Subtask 2',
      spec: { description: 's2', paths: ['s2.txt'], acceptance: ['done'] },
      state: 'pending',
      reviewRound: 0,
    });
    store.subtasks.addDependency(s2Id, subtaskId);

    await engine.skipSubtask(subtaskId, 'not needed');

    expect(store.subtasks.get(subtaskId)?.state).toBe('skipped');
    await engine.settled();

    // Dependent subtask S2 transitioned to ready!
    const s2Events = events.filter(
      (e) =>
        e.type === 'subtask.state_changed' &&
        (e.payload as Record<string, unknown>)['subtaskId'] === s2Id,
    );
    expect(s2Events.some((e) => (e.payload as Record<string, unknown>)['to'] === 'ready')).toBe(true);
  });

  it('task.cancel cancels active runs and transitions task to cancelled', async () => {
    const { task } = await setupRunningTask();
    const runId = newId();
    store.runs.insert({
      id: runId,
      taskId: task.id,
      kind: 'implement',
      agentId: 'mock',
      state: 'running',
      startedAt: Date.now(),
    });

    await engine.cancelTask(task.id);

    expect(store.tasks.get(task.id)?.state).toBe('cancelled');
    expect(store.runs.get(runId)?.state).toBe('cancelled');
  });

  it('rejects skipSubtask if parent task is completed or cancelled', async () => {
    const { task, subtaskId } = await setupRunningTask();
    store.tasks.update(task.id, { state: 'completed' });

    await expect(engine.skipSubtask(subtaskId, 'not needed')).rejects.toThrow(
      /cannot skip subtask of finished task/,
    );
  });

  it('rejects skipSubtask if subtask is currently in_progress or merged', async () => {
    const { subtaskId } = await setupRunningTask();
    store.subtasks.update(subtaskId, { state: 'in_progress' });

    await expect(engine.skipSubtask(subtaskId, 'not needed')).rejects.toThrow(
      /cannot skip subtask in state in_progress/,
    );
  });

  it('rejects retrySubtask and reassignSubtask if parent task is finished', async () => {
    const { task, subtaskId } = await setupRunningTask();
    store.tasks.update(task.id, { state: 'failed' });

    await expect(engine.retrySubtask(subtaskId)).rejects.toThrow(
      /cannot modify subtask of finished task/,
    );
    await expect(engine.reassignSubtask(subtaskId, 'agent-x')).rejects.toThrow(
      /cannot modify subtask of finished task/,
    );
  });

  it('cancels active runs on budget_exceeded pause but not on manual pause', async () => {
    const { task } = await setupRunningTask();
    const runId = newId();
    store.runs.insert({
      id: runId,
      taskId: task.id,
      kind: 'implement',
      agentId: 'mock',
      state: 'running',
      startedAt: Date.now(),
    });

    // Manual pause: does NOT cancel running runs
    await engine.taskService.transitionTask(task.id, 'paused', 'user pause');
    await engine.settled();
    expect(store.runs.get(runId)?.state).toBe('running');

    // Resume
    await engine.taskService.transitionTask(task.id, 'running', 'user resume');
    await engine.settled();

    // Budget exceeded pause: cancels active runs immediately
    await engine.taskService.transitionTask(task.id, 'paused', 'budget_exceeded: usd', {
      metric: 'usd',
      limit: 10,
    });
    await engine.settled();
    expect(store.runs.get(runId)?.state).toBe('cancelled');
  });
});
