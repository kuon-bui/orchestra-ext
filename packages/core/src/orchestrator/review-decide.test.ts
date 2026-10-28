import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCodes } from '@orchestra/protocol';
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
import type { CoreEvent } from '@orchestra/protocol';
import { Engine } from './engine.ts';

vi.setConfig({ testTimeout: 30_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let workspace: WorkspaceManager;
let engine: Engine;
let decideEvents: CoreEvent[];

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-decide-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  const bus = createEventBus();
  decideEvents = [];
  bus.on('*', (e) => decideEvents.push(e));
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

import { newId } from '../util/ids.ts';

describe('review.decide', () => {
  async function setupAwaitingTask() {
    const baseCommit = await workspace.headCommit();
    const taskId = newId();
    const integrationBranch = `orchestra/${taskId}`;
    await workspace.createBranch(integrationBranch, baseCommit);

    const task = {
      id: taskId,
      title: 'Decide Task',
      description: 'Waiting for review',
      state: 'awaiting_user_review' as const,
      mode: 'auto' as const,
      baseCommit,
      integrationBranch,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.tasks.insert(task);

    // Create subtask & integration branches and worktrees
    await workspace.createBranch(`orchestra/${task.id}-S1`, baseCommit);
    await workspace.createWorktree({
      taskId: task.id,
      key: 'S1',
      branch: `orchestra/${task.id}-S1`,
      startPoint: baseCommit,
    });
    await workspace.createWorktree({
      taskId: task.id,
      key: 'integration',
      branch: task.integrationBranch,
      startPoint: baseCommit,
    });

    // Commit something to integration branch so it can be merged
    const intWorktree = workspace.worktreePath(task.id, 'integration');
    writeFileSync(path.join(intWorktree, 'feature.txt'), 'done');
    await workspace.commitAll(intWorktree, 'integration commit');

    return task;
  }

  it('keep_branch completes task, removes worktrees, deletes subtask branch but keeps integration branch', async () => {
    const task = await setupAwaitingTask();

    await engine.decideReview({ taskId: task.id, decision: 'keep_branch' });
    await engine.settled();

    expect(store.tasks.get(task.id)?.state).toBe('completed');
    expect(existsSync(workspace.worktreePath(task.id, 'integration'))).toBe(false);
    expect(existsSync(workspace.worktreePath(task.id, 'S1'))).toBe(false);

    // Subtask branch deleted because keepBranches is false
    expect(await workspace.branchExists(`orchestra/${task.id}-S1`)).toBe(false);
    // Integration branch KEPT even though keepBranches is false
    expect(await workspace.branchExists(task.integrationBranch)).toBe(true);
  });

  it('reject cancels task and removes worktrees and branches', async () => {
    const task = await setupAwaitingTask();

    await engine.decideReview({ taskId: task.id, decision: 'reject' });
    await engine.settled();

    expect(store.tasks.get(task.id)?.state).toBe('cancelled');
    expect(existsSync(workspace.worktreePath(task.id, 'integration'))).toBe(false);
    expect(await workspace.branchExists(`orchestra/${task.id}-S1`)).toBe(false);
    expect(await workspace.branchExists(task.integrationBranch)).toBe(false);
  });

  it('merge refuses when main repository working tree is dirty', async () => {
    const task = await setupAwaitingTask();

    // Make main repo dirty
    writeFileSync(path.join(repo.path, 'dirty.txt'), 'dirty working tree');

    await expect(
      engine.decideReview({ taskId: task.id, decision: 'merge' }),
    ).rejects.toMatchObject({
      code: ErrorCodes.InvalidState,
    });

    expect(store.tasks.get(task.id)?.state).toBe('awaiting_user_review');
  });

  it('merge merges integration branch into main repo and completes task', async () => {
    const task = await setupAwaitingTask();

    await engine.decideReview({ taskId: task.id, decision: 'merge' });
    await engine.settled();

    expect(store.tasks.get(task.id)?.state).toBe('completed');
    expect(existsSync(path.join(repo.path, 'feature.txt'))).toBe(true);
    expect(readFileSync(path.join(repo.path, 'feature.txt'), 'utf8')).toBe('done');
    expect(existsSync(workspace.worktreePath(task.id, 'integration'))).toBe(false);
  });

  it('request_changes transitions task to running and amends plan with new subtasks', async () => {
    const task = await setupAwaitingTask();
    const planId = newId();
    // Add plan v1 to store
    store.plans.insert({
      id: planId,
      taskId: task.id,
      version: 1,
      authorAgent: 'planner',
      body: {
        summary: 'initial plan',
        subtasks: [
          {
            key: 'S1',
            title: 'Subtask 1',
            description: 'subtask 1',
            paths: ['s1.txt'],
            acceptance: ['done'],
            dependsOn: [],
          },
        ],
      },
      status: 'approved',
      createdAt: Date.now(),
    });
    // S1 subtask already merged
    store.subtasks.insert({
      id: newId(),
      taskId: task.id,
      planId,
      key: 'S1',
      title: 'Subtask 1',
      spec: { description: 's1', paths: ['s1.txt'], acceptance: ['done'] },
      state: 'merged',
      reviewRound: 1,
    });

    // Mock planner.amend:
    vi.spyOn(engine.planner, 'amend').mockImplementation(async (taskId, feedback) => {
      const v2Body = {
        summary: `amended plan: ${feedback}`,
        subtasks: [
          {
            key: 'S1',
            title: 'Subtask 1',
            description: 'subtask 1',
            paths: ['s1.txt'],
            acceptance: ['done'],
            dependsOn: [],
          },
          {
            key: 'S2',
            title: 'Subtask 2',
            description: 'subtask 2',
            paths: ['s2.txt'],
            acceptance: ['done'],
            dependsOn: ['S1'],
          },
        ],
      };
      const saved = await engine.taskService.savePlan(taskId, v2Body, 'planner');
      await engine.taskService.approvePlan(taskId, saved.version);
      return store.tasks.get(taskId)!;
    });

    await engine.decideReview({
      taskId: task.id,
      decision: 'request_changes',
      feedback: 'please add S2',
    });

    await engine.settled();

    expect(store.tasks.get(task.id)?.state).toBe('running');
    const subtasks = store.subtasks.listByTask(task.id);
    expect(subtasks.find((s) => s.key === 'S1')?.state).toBe('merged');
    const s2 = subtasks.find((s) => s.key === 'S2');
    expect(s2).toBeDefined();
    // S2 transitioned to ready upon plan approval
    const s2Events = decideEvents.filter(
      (e) =>
        e.type === 'subtask.state_changed' &&
        (e.payload as Record<string, unknown>)['subtaskId'] === s2?.id,
    );
    expect(s2Events.some((e) => (e.payload as Record<string, unknown>)['to'] === 'ready')).toBe(true);
  });

  it('request_changes fails the task when plan amendment throws', async () => {
    const task = await setupAwaitingTask();
    vi.spyOn(engine.planner, 'amend').mockRejectedValue(new Error('planner agent crashed'));

    await engine.decideReview({
      taskId: task.id,
      decision: 'request_changes',
      feedback: 'please add S2',
    });

    await engine.settled();

    expect(store.tasks.get(task.id)?.state).toBe('failed');
  });
});
