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
      clock: { now: () => 1234567890 },
    });

    expect(events.some((e) => e.type === 'run.ended' && e.runId === runId)).toBe(true);
    const endEvent = events.find((e) => e.type === 'run.ended' && e.runId === runId);
    expect(endEvent?.ts).toBe(1234567890);
    expect(endEvent?.payload).toMatchObject({
      state: 'failed',
      stopReason: 'core_restart',
    });
  });

  it('deletes plan branch using custom branchPrefix during recovery', async () => {
    const taskId = '01JA0000000000000000000099';
    const baseCommit = await workspace.headCommit();
    store.tasks.insert({
      id: taskId,
      title: 'T1',
      description: 'D1',
      state: 'planning',
      mode: 'auto',
      baseCommit,
      integrationBranch: `myprefix/${taskId}`,
      createdAt: 1000,
      updatedAt: 1000,
    });

    const customBranch = `myprefix/${taskId}-plan`;
    await workspace.createBranch(customBranch, baseCommit);
    expect(await workspace.branchExists(customBranch)).toBe(true);

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      branchPrefix: 'myprefix/',
    });

    expect(await workspace.branchExists(customBranch)).toBe(false);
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

  it('does not kill alive pid that is not an orchestra run process', async () => {
    const taskId = '01JA0000000000000000000071';
    const runId = '01JA0000000000000000000072';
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
      pid: 424242,
    });

    const killTree = vi.fn(async () => {});
    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      isAlive: () => true,
      isOrchestraRunProcess: () => false,
      killTree,
    });

    expect(killTree).not.toHaveBeenCalled();
  });

  it('kills alive pid when isOrchestraRunProcess is true', async () => {
    const taskId = '01JA0000000000000000000073';
    const runId = '01JA0000000000000000000074';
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
      pid: 424243,
    });

    const killTree = vi.fn(async () => {});
    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      isAlive: () => true,
      isOrchestraRunProcess: () => true,
      killTree,
    });

    expect(killTree).toHaveBeenCalledWith(424243);
  });

  it('marks subtask blocked when cleanWorktreeToCommit fails', async () => {
    const taskId = '01JA0000000000000000000061';
    const subtaskId = '01JA0000000000000000000062';
    const planId = '01JA0000000000000000000063';
    const runId = '01JA0000000000000000000064';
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

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted');

    const events: CoreEvent[] = [];
    const bus = createEventBus();
    bus.on('*', (e) => events.push(e));
    const publisher = createEventPublisher(store, bus);

    const setSubtaskBlocked = vi.fn(async (id: string, reason: string) => {
      store.subtasks.update(id, { state: 'blocked' });
      publisher.transact((append) => {
        append({
          taskId,
          type: 'subtask.state_changed',
          ts: Date.now(),
          payload: { subtaskId: id, key: 'S1', from: 'in_progress', to: 'blocked', reason },
        });
      });
    });

    await recover({
      store,
      workspace: {
        ...workspace,
        worktreePath: workspace.worktreePath.bind(workspace),
        cleanWorktreeToCommit: async () => {
          throw new Error('stash failed');
        },
      } as unknown as WorkspaceManager,
      repoPath: repo.path,
      logger: createTestLogger(),
      publisher,
      setSubtaskBlocked,
    });

    expect(setSubtaskBlocked).toHaveBeenCalledWith(subtaskId, expect.stringMatching(/stash|clean|worktree/i));
    expect(store.subtasks.get(subtaskId)?.state).toBe('blocked');
    expect(
      events.some(
        (e) =>
          e.type === 'subtask.state_changed' &&
          (e.payload as { to?: string }).to === 'blocked',
      ),
    ).toBe(true);
  });

  it('uses TaskService path so ready transition emits subtask.state_changed', async () => {
    const taskId = '01JA0000000000000000000051';
    const subtaskId = '01JA0000000000000000000052';
    const planId = '01JA0000000000000000000053';
    const runId = '01JA0000000000000000000054';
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

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted');

    const events: CoreEvent[] = [];
    const bus = createEventBus();
    bus.on('*', (e) => events.push(e));
    const publisher = createEventPublisher(store, bus);

    const setSubtaskReady = vi.fn(async (id: string) => {
      store.subtasks.update(id, { state: 'ready' });
      publisher.transact((append) => {
        append({
          taskId,
          type: 'subtask.state_changed',
          ts: Date.now(),
          payload: { subtaskId: id, key: 'S1', from: 'in_progress', to: 'ready', reason: 'core_restart' },
        });
      });
    });

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      publisher,
      setSubtaskReady,
    });

    expect(setSubtaskReady).toHaveBeenCalledWith(subtaskId);
    expect(store.subtasks.get(subtaskId)?.state).toBe('ready');
    expect(existsSync(path.join(worktree, 'dirty.txt'))).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === 'subtask.state_changed' &&
          (e.payload as { to?: string }).to === 'ready',
      ),
    ).toBe(true);
  });

  it('blocks subtask without cleaning when orphan process is alive but cannot be verified', async () => {
    const taskId = '01JA0000000000000000000081';
    const subtaskId = '01JA0000000000000000000082';
    const planId = '01JA0000000000000000000080';
    const runId = '01JA0000000000000000000083';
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
      pid: 424242,
    });

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted');

    const killTree = vi.fn(async () => {});
    const cleanSpy = vi.spyOn(workspace, 'cleanWorktreeToCommit');
    const setSubtaskBlocked = vi.fn(async (id: string) => {
      store.subtasks.update(id, { state: 'blocked' });
    });
    const setSubtaskReady = vi.fn(async () => {});

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      isAlive: () => true,
      verifyRunProcess: () => false,
      killTree,
      setSubtaskBlocked,
      setSubtaskReady,
    });

    expect(killTree).not.toHaveBeenCalled();
    expect(cleanSpy).not.toHaveBeenCalled();
    expect(setSubtaskReady).not.toHaveBeenCalled();
    expect(setSubtaskBlocked).toHaveBeenCalledWith(
      subtaskId,
      expect.stringMatching(/orphan_process_unverified.*424242/),
    );
    expect(store.subtasks.get(subtaskId)?.state).toBe('blocked');
    expect(existsSync(path.join(worktree, 'dirty.txt'))).toBe(true);
  });

  it('kills process, cleans worktree, and sets subtask ready when orphan process is verified', async () => {
    const taskId = '01JA0000000000000000000091';
    const subtaskId = '01JA0000000000000000000092';
    const planId = '01JA0000000000000000000090';
    const runId = '01JA0000000000000000000093';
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
      pid: 424243,
    });

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted');

    const killTree = vi.fn(async () => {});
    const cleanSpy = vi.spyOn(workspace, 'cleanWorktreeToCommit');
    const setSubtaskReady = vi.fn(async (id: string) => {
      store.subtasks.update(id, { state: 'ready' });
    });

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      isAlive: () => true,
      verifyRunProcess: () => true,
      killTree,
      setSubtaskReady,
    });

    expect(killTree).toHaveBeenCalledWith(424243);
    expect(cleanSpy).toHaveBeenCalled();
    expect(setSubtaskReady).toHaveBeenCalledWith(subtaskId);
    expect(store.subtasks.get(subtaskId)?.state).toBe('ready');
    expect(existsSync(path.join(worktree, 'dirty.txt'))).toBe(false);
  });

  it('cleans worktree and sets subtask ready when orphan process PID is dead', async () => {
    const taskId = '01JA0000000000000000000101';
    const subtaskId = '01JA0000000000000000000102';
    const planId = '01JA0000000000000000000100';
    const runId = '01JA0000000000000000000103';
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
      pid: 424244,
    });

    const worktree = await workspace.createWorktree({
      taskId,
      key: 'S1',
      branch: `orchestra/${taskId}-S1`,
      startPoint: baseCommit,
    });
    writeFileSync(path.join(worktree, 'dirty.txt'), 'uncommitted');

    const killTree = vi.fn(async () => {});
    const cleanSpy = vi.spyOn(workspace, 'cleanWorktreeToCommit');
    const setSubtaskReady = vi.fn(async (id: string) => {
      store.subtasks.update(id, { state: 'ready' });
    });

    await recover({
      store,
      workspace,
      repoPath: repo.path,
      logger: createTestLogger(),
      isAlive: () => false,
      killTree,
      setSubtaskReady,
    });

    expect(killTree).not.toHaveBeenCalled();
    expect(cleanSpy).toHaveBeenCalled();
    expect(setSubtaskReady).toHaveBeenCalledWith(subtaskId);
    expect(store.subtasks.get(subtaskId)?.state).toBe('ready');
    expect(existsSync(path.join(worktree, 'dirty.txt'))).toBe(false);
  });
});
