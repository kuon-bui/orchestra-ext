import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigV1, CoreEvent } from '@orchestra/protocol';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { TaskService } from '../orchestrator/task-service.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { systemClock } from '../util/clock.ts';
import { createBudgetTracker } from './budget-tracker.ts';
import type { BudgetTracker } from './budget-tracker.ts';

let fx: StoreFixture;
let events: CoreEvent[];
let taskService: TaskService;
let publisher: ReturnType<typeof createEventPublisher>;
let config: ConfigV1;
let nowMs: number;

const clock = {
  now: () => nowMs,
  setTimeout: systemClock.setTimeout,
  clearTimeout: systemClock.clearTimeout,
};

beforeEach(() => {
  fx = createStoreFixture();
  events = [];
  nowMs = 1000;
  const bus = createEventBus();
  bus.on('*', (e) => events.push(e));
  publisher = createEventPublisher(fx.store, bus);
  taskService = new TaskService({
    store: fx.store,
    bus,
    clock,
    workspace: {
      headCommit: async () => 'mock-head',
      createBranch: async () => {},
      deleteBranch: async () => {},
    },
  });
  config = {
    version: 1,
    limits: {
      taskBudgetUsd: 5.0,
      taskMaxTokens: 100_000,
      runHardTimeoutSec: 1800,
      runIdleTimeoutSec: 300,
    },
  } as ConfigV1;
});

afterEach(() => {
  fx.cleanup();
});

function tracker(overrides: Partial<Parameters<typeof createBudgetTracker>[0]> = {}): BudgetTracker {
  return createBudgetTracker({
    store: fx.store,
    publisher,
    taskService,
    clock,
    config: () => config,
    logger: createTestLogger(),
    ...overrides,
  });
}

describe('BudgetTracker', () => {
  it('updates run row in store and tracks running totals across runs', async () => {
    const bt = tracker();
    const runId1 = fx.insertRun();
    await bt.recordUsage(fx.taskId, runId1, { costUsd: 1.5, inputTokens: 10_000, outputTokens: 2_000 });

    const runRow1 = fx.store.runs.get(runId1);
    expect(runRow1).toMatchObject({
      costUsd: 1.5,
      inputTokens: 10_000,
      outputTokens: 2_000,
    });

    const status1 = bt.getStatus(fx.taskId);
    expect(status1.totalCostUsd).toBe(1.5);
    expect(status1.totalTokens).toBe(12_000);

    // Another run in the same task
    const runId2 = fx.insertRun();
    await bt.recordUsage(fx.taskId, runId2, { costUsd: 1.0, inputTokens: 5_000, outputTokens: 1_000 });

    const status2 = bt.getStatus(fx.taskId);
    expect(status2.totalCostUsd).toBe(2.5);
    expect(status2.totalTokens).toBe(18_000);
  });

  it('emits budget.warning once at >= 80% of USD budget', async () => {
    const bt = tracker();
    const runId = fx.insertRun();

    // 70% ($3.50 of $5.00) -> no warning
    await bt.recordUsage(fx.taskId, runId, { costUsd: 3.5 });
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(0);

    // 82% ($4.10 of $5.00) -> warning emitted
    await bt.recordUsage(fx.taskId, runId, { costUsd: 4.1 });
    const warnings = events.filter((e) => e.type === 'budget.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.warning',
      payload: {
        metric: 'usd',
        current: 4.1,
        limit: 5.0,
        percent: 82,
      },
    });

    // 90% ($4.50 of $5.00) -> warning NOT emitted again
    await bt.recordUsage(fx.taskId, runId, { costUsd: 4.5 });
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(1);
  });

  it('emits budget.warning once at >= 80% of token budget', async () => {
    const bt = tracker();
    const runId = fx.insertRun();

    // 85,000 tokens of 100,000 -> warning emitted
    await bt.recordUsage(fx.taskId, runId, { inputTokens: 80_000, outputTokens: 5_000 });
    const warnings = events.filter((e) => e.type === 'budget.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.warning',
      payload: {
        metric: 'tokens',
        current: 85_000,
        limit: 100_000,
        percent: 85,
      },
    });

    // Subsequent increase below 100% doesn't warn again
    await bt.recordUsage(fx.taskId, runId, { inputTokens: 90_000, outputTokens: 5_000 });
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(1);
  });

  it('emits budget.exceeded and pauses task at >= 100% of USD budget', async () => {
    const bt = tracker();
    const runId = fx.insertRun();

    await bt.recordUsage(fx.taskId, runId, { costUsd: 5.25 });

    const exceeded = events.filter((e) => e.type === 'budget.exceeded');
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.exceeded',
      payload: {
        metric: 'usd',
        current: 5.25,
        limit: 5.0,
      },
    });

    const task = fx.store.tasks.get(fx.taskId);
    expect(task?.state).toBe('paused');
    expect(task?.pausedFrom).toBe('running');
  });

  it('emits budget.exceeded and pauses task at >= 100% of token budget', async () => {
    const bt = tracker();
    const runId = fx.insertRun();

    await bt.recordUsage(fx.taskId, runId, { inputTokens: 90_000, outputTokens: 15_000 });

    const exceeded = events.filter((e) => e.type === 'budget.exceeded');
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.exceeded',
      payload: {
        metric: 'tokens',
        current: 105_000,
        limit: 100_000,
      },
    });

    const task = fx.store.tasks.get(fx.taskId);
    expect(task?.state).toBe('paused');
  });

  it('enforces task-specific budget override over global config', async () => {
    // Task has explicit budget: $2.00, 50,000 tokens
    fx.store.tasks.update(fx.taskId, {
      budget: { maxUsd: 2.0, maxTokens: 50_000 },
    });

    const bt = tracker();
    const runId = fx.insertRun();

    // $1.70 is >80% of $2.00
    await bt.recordUsage(fx.taskId, runId, { costUsd: 1.7 });
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(1);

    // $2.10 exceeds $2.00
    await bt.recordUsage(fx.taskId, runId, { costUsd: 2.1 });
    expect(events.filter((e) => e.type === 'budget.exceeded')).toHaveLength(1);
    expect(fx.store.tasks.get(fx.taskId)?.state).toBe('paused');
  });

  it('allows resuming task with a raised budget and resets warnings', async () => {
    const bt = tracker();
    const runId = fx.insertRun();

    // 84% ($4.20 of $5.00) -> 1st warning
    await bt.recordUsage(fx.taskId, runId, { costUsd: 4.2 });
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(1);

    // Exceed $5.00 limit -> pauses
    await bt.recordUsage(fx.taskId, runId, { costUsd: 5.1 });
    expect(fx.store.tasks.get(fx.taskId)?.state).toBe('paused');

    // Resume with raised budget: $10.00
    await taskService.resumeTask(fx.taskId, {
      budget: { maxUsd: 10.0 },
      reason: 'user raised budget',
    });
    bt.reset(fx.taskId);

    const taskAfterResume = fx.store.tasks.get(fx.taskId);
    expect(taskAfterResume?.state).toBe('running');
    expect(taskAfterResume?.budget).toEqual({ maxUsd: 10.0 });

    // New usage: $7.00 (<80% of $10.00) -> running, no new warning
    await bt.recordUsage(fx.taskId, runId, { costUsd: 7.0 });
    expect(fx.store.tasks.get(fx.taskId)?.state).toBe('running');
    expect(events.filter((e) => e.type === 'budget.warning')).toHaveLength(1);

    // Usage reaches $8.50 (>=80% of $10.00) -> new warning emitted!
    await bt.recordUsage(fx.taskId, runId, { costUsd: 8.5 });
    const warnings = events.filter((e) => e.type === 'budget.warning');
    expect(warnings).toHaveLength(2); // 1st was for $5 limit, 2nd for $10 limit
    expect(warnings[1]?.payload).toMatchObject({
      metric: 'usd',
      current: 8.5,
      limit: 10.0,
      percent: 85,
    });
  });

  it('preserves other budget fields when resuming with a partial budget update', async () => {
    fx.store.tasks.update(fx.taskId, {
      budget: { maxUsd: 5.0, maxTokens: 50_000, maxDurationSec: 3600 },
    });
    await taskService.transitionTask(fx.taskId, 'paused', 'test pause');

    await taskService.resumeTask(fx.taskId, {
      budget: { maxUsd: 10.0 },
    });

    const task = fx.store.tasks.get(fx.taskId);
    expect(task?.budget).toEqual({
      maxUsd: 10.0,
      maxTokens: 50_000,
      maxDurationSec: 3600,
    });
  });

  it('enforces task wall-clock duration limit when maxDurationSec is configured', async () => {
    // Task created with maxDurationSec: 60
    fx.store.tasks.update(fx.taskId, {
      budget: { maxDurationSec: 60 },
      createdAt: nowMs,
    });

    const bt = tracker();

    // 30 seconds later -> not exceeded
    nowMs += 30_000;
    const ok = await bt.checkWallClock(fx.taskId);
    expect(ok).toBe(true);
    expect(events.filter((e) => e.type === 'budget.exceeded')).toHaveLength(0);

    // 65 seconds total -> exceeded, pauses task
    nowMs += 35_000;
    const exceeded = await bt.checkWallClock(fx.taskId);
    expect(exceeded).toBe(false);

    const exceededEvents = events.filter((e) => e.type === 'budget.exceeded');
    expect(exceededEvents).toHaveLength(1);
    expect(exceededEvents[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.exceeded',
      payload: {
        metric: 'duration',
        limit: 60,
      },
    });
    expect(fx.store.tasks.get(fx.taskId)?.state).toBe('paused');
  });

  it('checks wall-clock duration limit when recordUsage is called', async () => {
    fx.store.tasks.update(fx.taskId, {
      budget: { maxDurationSec: 60 },
      createdAt: nowMs,
    });
    const bt = tracker();
    const runId = fx.insertRun();

    // 70 seconds later, usage arrives
    nowMs += 70_000;
    await bt.recordUsage(fx.taskId, runId, { costUsd: 0.1 });

    const exceededEvents = events.filter((e) => e.type === 'budget.exceeded');
    expect(exceededEvents).toHaveLength(1);
    expect(exceededEvents[0]).toMatchObject({
      taskId: fx.taskId,
      type: 'budget.exceeded',
      payload: {
        metric: 'duration',
        limit: 60,
      },
    });
    expect(fx.store.tasks.get(fx.taskId)?.state).toBe('paused');
  });
});
