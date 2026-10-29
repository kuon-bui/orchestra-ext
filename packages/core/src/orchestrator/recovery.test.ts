import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTranscriptWriter } from '../store/transcript.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { repoDataDir } from '../util/paths.ts';
import { createTestLogger } from '../util/log.ts';
import { purgeOldTasks, recover } from './recovery.ts';

vi.setConfig({ testTimeout: 30_000 });

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let workspace: WorkspaceManager;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-rec-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
});

afterEach(() => {
  store.close();
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('recovery', () => {
  it('marks running/starting runs as failed(core_restart) and readies in_progress subtasks', async () => {
    const taskId = '01JA0000000000000000000001';
    const subtaskId = '01JA0000000000000000000002';
    const planId = '01JA0000000000000000000003';
    const runId = '01JA0000000000000000000004';

    const baseCommit = await workspace.headCommit();
    store.tasks.insert({
      id: taskId,
      title: 'T1',
      description: 'D1',
      state: 'running',
      mode: 'auto',
      baseCommit,
      integrationBranch: `orchestra/${taskId}`,
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.plans.insert({
      id: planId,
      taskId,
      version: 1,
      authorAgent: 'claude',
      body: { summary: 'plan', subtasks: [] },
      status: 'approved',
      createdAt: 1000,
    });
    store.subtasks.insert({
      id: subtaskId,
      taskId,
      planId,
      key: 'S1',
      title: 'Sub 1',
      spec: { description: 'sub 1', paths: ['a.txt'], acceptance: ['ok'] },
      state: 'in_progress',
      branch: `orchestra/${taskId}-S1`,
      reviewRound: 0,
    });
    store.runs.insert({
      id: runId,
      taskId,
      subtaskId,
      kind: 'implement',
      agentId: 'claude',
      state: 'running',
      startedAt: 1000,
    });

    // Create a subtask worktree with uncommitted changes
    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted work');

    let ticked = false;
    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      tickTask: async (id) => {
        if (id === taskId) ticked = true;
      },
    });

    // Run marked failed
    const run = store.runs.get(runId);
    expect(run?.state).toBe('failed');
    expect(run?.stopReason).toBe('core_restart');

    // Subtask returned to ready
    const subtask = store.subtasks.get(subtaskId);
    expect(subtask?.state).toBe('ready');

    // Uncommitted changes stashed and worktree reset
    expect(existsSync(path.join(worktree, 'dirty.txt'))).toBe(false);

    // Running task ticked
    expect(ticked).toBe(true);
  });

  it('purges tasks older than retentionDays including database rows and transcripts', async () => {
    const taskIdOld = '01JA0000000000000000000010';
    const planIdOld = '01JA0000000000000000000011';
    const subtaskIdOld = '01JA0000000000000000000012';
    const runIdOld = '01JA0000000000000000000013';
    const taskIdRecent = '01JA0000000000000000000020';

    const now = 100_000_000_000;
    const oldTime = now - 31 * 24 * 3600 * 1000; // 31 days old

    store.tasks.insert({
      id: taskIdOld,
      title: 'Old Closed Task',
      description: 'Closed long ago',
      state: 'completed',
      mode: 'auto',
      baseCommit: 'abc',
      integrationBranch: `orchestra/${taskIdOld}`,
      createdAt: oldTime,
      updatedAt: oldTime,
    });
    store.plans.insert({
      id: planIdOld,
      taskId: taskIdOld,
      version: 1,
      authorAgent: 'claude',
      body: { summary: 'plan', subtasks: [] },
      status: 'approved',
      createdAt: oldTime,
    });
    store.subtasks.insert({
      id: subtaskIdOld,
      taskId: taskIdOld,
      planId: planIdOld,
      key: 'S1',
      title: 'Sub 1',
      spec: { description: 'sub 1', paths: ['a.txt'], acceptance: ['ok'] },
      state: 'merged',
      reviewRound: 1,
    });
    store.runs.insert({
      id: runIdOld,
      taskId: taskIdOld,
      subtaskId: subtaskIdOld,
      kind: 'implement',
      agentId: 'claude',
      state: 'succeeded',
      startedAt: oldTime,
    });

    const writer = createTranscriptWriter(repo.path, runIdOld);
    writer.write({ ts: oldTime, dir: 'in', data: { text: 'hello' } });
    writer.close();
    expect(existsSync(writer.path)).toBe(true);

    store.tasks.insert({
      id: taskIdRecent,
      title: 'Recent Closed Task',
      description: 'Closed yesterday',
      state: 'completed',
      mode: 'auto',
      baseCommit: 'abc',
      integrationBranch: `orchestra/${taskIdRecent}`,
      createdAt: now - 86400000,
      updatedAt: now - 86400000,
    });

    const purgedCount = await purgeOldTasks({
      store,
      repoPath: repo.path,
      retentionDays: 30,
      now,
    });

    expect(purgedCount).toBe(1);
    expect(store.tasks.get(taskIdOld)).toBeUndefined();
    expect(store.runs.get(runIdOld)).toBeUndefined();
    expect(existsSync(writer.path)).toBe(false);

    // Recent task retained
    expect(store.tasks.get(taskIdRecent)).toBeDefined();
  });

  it('publishes run.ended event when failing orphaned runs on recovery', async () => {
    const taskId = '01JA0000000000000000000091';
    const runId = '01JA0000000000000000000092';
    const baseCommit = await workspace.headCommit();

    store.tasks.insert({
      id: taskId,
      title: 'T1',
      description: 'D1',
      state: 'running',
      mode: 'auto',
      baseCommit,
      integrationBranch: `orchestra/${taskId}`,
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.runs.insert({
      id: runId,
      taskId,
      kind: 'implement',
      agentId: 'claude',
      state: 'running',
      startedAt: 1000,
    });

    const events: CoreEvent[] = [];
    const bus = createEventBus();
    bus.on('*', (e) => events.push(e));
    const publisher = createEventPublisher(store, bus);

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      publisher,
    });

    expect(events.some((e) => e.type === 'run.ended' && e.runId === runId)).toBe(true);
    const endEvent = events.find((e) => e.type === 'run.ended' && e.runId === runId);
    expect(endEvent?.payload).toMatchObject({
      state: 'failed',
      stopReason: 'core_restart',
    });
  });

  it('resumes running task using resumeTask callback on recovery', async () => {
    const taskId = '01JA0000000000000000000081';
    const baseCommit = await workspace.headCommit();
    store.tasks.insert({
      id: taskId,
      title: 'T1',
      description: 'D1',
      state: 'running',
      mode: 'auto',
      baseCommit,
      integrationBranch: `orchestra/${taskId}`,
      createdAt: 1000,
      updatedAt: 1000,
    });

    let resumedTaskId: string | undefined;
    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      resumeTask: (id) => {
        resumedTaskId = id;
      },
    });

    expect(resumedTaskId).toBe(taskId);
  });
});
