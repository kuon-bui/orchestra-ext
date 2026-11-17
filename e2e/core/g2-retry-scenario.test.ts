import { afterEach, describe, expect, it } from 'vitest';
import type { TaskDetail } from '@orchestra/protocol';
import { g2MockAgents } from '../../scripts/g2/mock-home.mjs';
import { buildRepoConfig } from '../helpers/g1-task.ts';
import { startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

// What `run-g2.mjs --mock --scenario g2-ide-retry` relies on, checked against the real core without an IDE:
// S1 ends `failed` while the task keeps `running` (so the board shows Retry instead of a finished task), and
// one user retry lets the task complete.
describe('G2 mock scenario g2-ide-retry (core only)', () => {
  let h: CoreHarness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('fails S1 once, keeps the task running, and completes after one retry', async () => {
    h = await startCoreHarness({
      scenarioCase: 'g2-ide-retry',
      agents: (home) => g2MockAgents('g2-ide-retry', home),
      roles: buildRepoConfig().roles as Record<string, unknown>,
      limits: { runHardTimeoutSec: 30, runIdleTimeoutSec: 20 },
    });
    const harness = h;
    // The IDE answers 9router's `npm test` question in the real G2 run; here the test does.
    harness.client.onEvent((e) => {
      if (e.type !== 'permission.requested') return;
      const { requestId } = e.payload as { requestId: string };
      void harness.client.call('permission.respond', { requestId, optionId: 'allow' }).catch(() => {});
    });
    const { taskId } = await harness.client.call('task.create', {
      title: 'g2 retry',
      description: 'g2 retry scenario',
      mode: 'auto',
    });

    const deadline = Date.now() + 60_000;
    let detail: TaskDetail = await harness.client.call('task.get', { taskId });
    while (Date.now() < deadline) {
      detail = await harness.client.call('task.get', { taskId });
      if (detail.subtasks.some((s) => s.state === 'failed')) break;
      if (['awaiting_user_review', 'completed', 'failed', 'cancelled'].includes(detail.task.state)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const s1 = detail.subtasks.find((s) => s.key === 'S1');
    expect(s1?.state).toBe('failed');
    expect(detail.task.state).toBe('running');

    await harness.client.call('subtask.retry', { subtaskId: s1!.id });
    const review = await harness.waitForTaskState(taskId, ['awaiting_user_review', 'failed', 'cancelled']);
    expect(review.task.state).toBe('awaiting_user_review');
    await harness.client.call('review.decide', { taskId, decision: 'keep_branch' });
    const done = await harness.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);
    expect(done.task.state).toBe('completed');

    const s1Implements = done.runs.filter((r) => r.kind === 'implement' && r.subtaskId === s1!.id);
    // Two attempts with an invalid report (the core retries a bad report once), then the user's retry.
    expect(s1Implements).toHaveLength(3);
    expect(done.subtasks.every((s) => s.state === 'merged')).toBe(true);
  });
});
