import { afterEach, describe, expect, it } from 'vitest';
import type { CoreEvent, TaskDetail } from '@orchestra/protocol';
import { G2_SCENARIOS, g2MockAgents } from '../../scripts/g2/mock-home.mjs';
import { buildRepoConfig } from '../helpers/g1-task.ts';
import { startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

// What `run-g2.mjs --mock --scenario g2-ide-budget` relies on, checked against the real core without an IDE: the
// g2-ide mock costs ($0.01 per implement/fix run) cross the scenario's tiny task budget, so the task pauses with
// `budget_exceeded: usd`; one resume with the board's pre-filled budget (ceil(current) + limit) lets it complete.
describe('G2 mock scenario g2-ide-budget (core only)', () => {
  let h: CoreHarness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('pauses once on the usd budget and completes after one resume with the raised budget', async () => {
    const limits = G2_SCENARIOS['g2-ide-budget']?.limits;
    expect(limits).toEqual({ taskBudgetUsd: 0.015 });
    h = await startCoreHarness({
      scenarioCase: 'g2-ide',
      agents: (home) => g2MockAgents('g2-ide-budget', home),
      roles: buildRepoConfig().roles as Record<string, unknown>,
      limits: { runHardTimeoutSec: 30, runIdleTimeoutSec: 20, ...limits },
    });
    const harness = h;
    const events: CoreEvent[] = [];
    harness.client.onEvent((e) => {
      events.push(e);
      // The IDE answers 9router's `npm test` question in the real G2 run; here the test does.
      if (e.type !== 'permission.requested') return;
      const { requestId } = e.payload as { requestId: string };
      void harness.client.call('permission.respond', { requestId, optionId: 'allow' }).catch(() => {});
    });
    const { taskId } = await harness.client.call('task.create', {
      title: 'g2 budget',
      description: 'g2 budget scenario',
      mode: 'auto',
    });

    const paused = await harness.waitForTaskState(taskId, ['paused', 'awaiting_user_review', 'completed', 'failed']);
    expect(paused.task.state).toBe('paused');
    const pause = events.find(
      (e) => e.taskId === taskId && e.type === 'task.state_changed' && (e.payload as { to?: string }).to === 'paused',
    )?.payload as { reason: string; metric: string; current: number; limit: number };
    expect(pause).toMatchObject({ reason: 'budget_exceeded: usd', metric: 'usd', limit: 0.015 });
    expect(pause.current).toBeGreaterThanOrEqual(0.015);

    // What the board pre-fills: ceil(current) + limit.
    const maxUsd = Math.ceil(pause.current) + pause.limit;
    await harness.client.call('task.resume', { taskId, budget: { maxUsd } });

    let detail: TaskDetail = await harness.waitForTaskState(taskId, ['awaiting_user_review', 'paused', 'failed', 'cancelled']);
    expect(detail.task.state).toBe('awaiting_user_review');
    await harness.client.call('review.decide', { taskId, decision: 'keep_branch' });
    detail = await harness.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);
    expect(detail.task.state).toBe('completed');
    expect(detail.task.budget?.maxUsd).toBe(maxUsd);
    const pauses = events.filter(
      (e) => e.taskId === taskId && e.type === 'task.state_changed' && (e.payload as { to?: string }).to === 'paused',
    );
    expect(pauses).toHaveLength(1);
  }, 90_000);
});
