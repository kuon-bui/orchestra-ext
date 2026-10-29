import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let h: CoreHarness | undefined;

afterEach(async () => {
  if (h) {
    await h.cleanup();
    h = undefined;
  }
});

describe('e2e/core', () => {
  it('1 happy path: plan → parallel implement → review → merge → verify → keep_branch', async () => {
    h = await startCoreHarness({
      scenarioCase: 'happy',
      verify: ['node --test'],
    });
    const mainHead = h.repo.git(['rev-parse', 'HEAD']);
    const detail = await h.createAndDrive({
      title: 'helpers',
      description: 'Add multiply/divide helpers and document them.',
    });
    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks.map((s) => s.key).sort()).toEqual(['S1', 'S2', 'S3']);
    expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);

    expect(h.repo.git(['rev-parse', 'HEAD'])).toBe(mainHead);
    const dirty = h.repo
      .git(['status', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l && !l.includes('.orchestra'));
    expect(dirty).toEqual([]);

    const branch = detail.task.integrationBranch;
    const commits = h.repo.git(['rev-list', '--count', `${mainHead}..${branch}`]).trim();
    expect(Number(commits)).toBeGreaterThanOrEqual(3);
    expect(h.repo.git(['cat-file', '-e', `${branch}:src/multiply.js`])).toBe('');
    expect(h.repo.git(['cat-file', '-e', `${branch}:src/divide.js`])).toBe('');
    expect(h.repo.git(['cat-file', '-e', `${branch}:docs/helpers.md`])).toBe('');

    // Assert verify commands executed and recorded
    const cmdResult = h.events.find(
      (e) => e.type === 'integration.result' && (e.payload as Record<string, unknown>)['scope'] === 'command',
    );
    expect(cmdResult).toBeDefined();
    expect((cmdResult?.payload as Record<string, unknown>)['ok']).toBe(true);
    const logPath = (cmdResult?.payload as Record<string, unknown>)['logPath'] as string;
    expect(typeof logPath).toBe('string');
    expect(existsSync(logPath)).toBe(true);
  });

  it('2 review request_changes → fix → approve', async () => {
    h = await startCoreHarness({ scenarioCase: 'review-fix' });
    const detail = await h.createAndDrive({ title: 'review-fix' });
    expect(detail.task.state).toBe('completed');
    expect(detail.reviews.length).toBeGreaterThanOrEqual(2);
    expect(detail.reviews.some((r) => r.verdict === 'request_changes')).toBe(true);
    expect(detail.reviews.some((r) => r.verdict === 'approve')).toBe(true);
    const tip = detail.task.integrationBranch;
    expect(h.repo.git(['show', `${tip}:src/note.txt`])).toContain('footer');
  });

  it('3 verify fails once → integrate_fix → pass', async () => {
    h = await startCoreHarness({
      scenarioCase: 'verify-fix',
      verify: ['node scripts/check-marker.mjs'],
    });
    const detail = await h.createAndDrive({ title: 'verify-fix' });
    expect(detail.task.state).toBe('completed');
    expect(detail.runs.some((r) => r.kind === 'integrate_fix')).toBe(true);
    const tip = detail.task.integrationBranch;
    expect(h.repo.git(['cat-file', '-e', `${tip}:src/marker.txt`])).toBe('');
  });

  it('4 merge conflict → fix → merged', async () => {
    h = await startCoreHarness({ scenarioCase: 'conflict' });
    const detail = await h.createAndDrive({ title: 'conflict' });
    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);
    const tip = detail.task.integrationBranch;
    const content = h.repo.git(['show', `${tip}:shared.txt`]);
    expect(content.length).toBeGreaterThan(0);
  });

  it('5 agent hang → timeout → reassigned', async () => {
    h = await startCoreHarness({
      scenarioCase: 'hang',
      limits: { runHardTimeoutSec: 3, runIdleTimeoutSec: 2 },
    });
    const detail = await h.createAndDrive({ title: 'hang' });
    expect(detail.task.state).toBe('completed');
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement');
    expect(implementRuns.some((r) => r.state === 'timed_out')).toBe(true);
    expect(implementRuns.some((r) => r.state === 'succeeded' && r.agentId === 'mock-codex')).toBe(true);
  });

  it('6 agent crash mid-run → retry', async () => {
    h = await startCoreHarness({
      scenarioCase: 'crash',
      statefulAgents: ['mock-codex'],
      implementers: ['mock-codex'],
    });
    const detail = await h.createAndDrive({ title: 'crash' });
    expect(detail.task.state).toBe('completed');
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement');
    expect(implementRuns.some((r) => r.state === 'failed')).toBe(true);
    expect(implementRuns.some((r) => r.state === 'succeeded')).toBe(true);
  });

  it('7 bad schema twice → subtask failed/blocked', async () => {
    h = await startCoreHarness({
      scenarioCase: 'bad-schema',
      statefulAgents: ['mock-codex'],
      implementers: ['mock-codex'],
    });
    const { taskId } = await h.client.call('task.create', {
      title: 'bad-schema',
      description: 'bad schema twice',
      mode: 'auto',
    });
    await h.client.subscribeEvents(taskId, 0);
    const deadline = Date.now() + 90_000;
    let detail = await h.client.call('task.get', { taskId });
    while (Date.now() < deadline) {
      detail = await h.client.call('task.get', { taskId });
      if (detail.subtasks.some((s) => s.state === 'failed' || s.state === 'blocked')) break;
      if (detail.task.state === 'failed' || detail.task.state === 'cancelled') break;
      if (detail.task.state === 'awaiting_user_review' || detail.task.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const badSub = detail.subtasks.find((s) => s.state === 'failed' || s.state === 'blocked');
    expect(badSub).toBeDefined();

    // Verify exactly 2 attempts were made before subtask failed due to schema
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement' && r.subtaskId === badSub!.id);
    expect(implementRuns).toHaveLength(2);
  });

  it(
    '8 core restart mid-task → recovery completes',
    async () => {
      h = await startCoreHarness({
        scenarioCase: 'restart',
        idleTimeoutSec: 180,
        implementers: ['mock-codex'],
      });
      const { taskId } = await h.client.call('task.create', {
        title: 'restart',
        description: 'restart mid-task',
        mode: 'auto',
      });
      await h.client.subscribeEvents(taskId, 0);

      let activeRunId: string | undefined;
      for (let i = 0; i < 50; i++) {
        const d = await h.client.call('task.get', { taskId });
        const run = d.runs.find(
          (r) => r.kind === 'implement' && (r.state === 'running' || r.state === 'starting'),
        );
        if (run) {
          activeRunId = run.id;
          break;
        }
        if (d.task.state === 'awaiting_user_review' || d.task.state === 'completed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(activeRunId).toBeDefined();

      const { connectOrSpawn, killTree, readCoreLock, releaseCoreLock } = await import(
        '@orchestra/core'
      );
      const { MAIN } = await import('../helpers/core-harness.ts');

      const lock = readCoreLock(h.repo.path);
      expect(lock).toBeTruthy();
      await h.client.close();
      await killTree(lock!.pid);
      releaseCoreLock(h.repo.path);
      await new Promise((r) => setTimeout(r, 500));

      process.env.ORCHESTRA_HOME = h.home;
      h.client = await connectOrSpawn(h.repo.path, {
        clientName: 'e2e-core-restart',
        timeoutMs: 20_000,
        spawnCommand: {
          command: process.execPath,
          args: [MAIN, 'serve', '--repo', h.repo.path, '--idle-timeout-sec', '120'],
        },
      });
      h.client.onEvent((ev) => h!.events.push(ev));
      await h.client.subscribeEvents(taskId, 0);

      let detail = await h.waitForTaskState(
        taskId,
        ['awaiting_user_review', 'completed', 'failed', 'cancelled'],
        45_000,
      );
      if (detail.task.state === 'awaiting_user_review') {
        await h.client.call('review.decide', { taskId, decision: 'keep_branch' });
        detail = await h.waitForTaskState(taskId, ['completed', 'failed', 'cancelled'], 30_000);
      }
      expect(detail.task.state).toBe('completed');

      // Assert that the active run killed was marked failed with core_restart
      const killedRun = detail.runs.find((r) => r.id === activeRunId);
      expect(killedRun?.state).toBe('failed');
      expect(killedRun?.stopReason).toBe('core_restart');
    },
    90_000,
  );

  it('9 budget exceeded → paused → resume with higher budget → completes', async () => {
    h = await startCoreHarness({ scenarioCase: 'budget' });
    const { taskId } = await h.client.call('task.create', {
      title: 'budget',
      description: 'budget pause resume',
      mode: 'auto',
      budget: { maxUsd: 0.5 },
    });
    await h.client.subscribeEvents(taskId, 0);

    const paused = await h.waitForTaskState(taskId, ['paused', 'completed', 'failed']);
    expect(paused.task.state).toBe('paused');
    expect(h.events.some((e) => e.taskId === taskId && e.type === 'budget.exceeded')).toBe(true);

    await h.client.call('task.resume', { taskId, budget: { maxUsd: 5 } });
    let detail = await h.waitForTaskState(taskId, [
      'awaiting_user_review',
      'completed',
      'failed',
      'paused',
    ]);
    if (detail.task.state === 'awaiting_user_review') {
      await h.client.call('review.decide', { taskId, decision: 'keep_branch' });
      detail = await h.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);
    }
    expect(detail.task.state).toBe('completed');
  });
});

