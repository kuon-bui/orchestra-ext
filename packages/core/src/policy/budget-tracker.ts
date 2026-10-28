import type { ConfigV1 } from '@orchestra/protocol';
import type { TaskService } from '../orchestrator/task-service.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { Store } from '../store/index.ts';
import type { Clock } from '../util/clock.ts';
import type { Logger } from '../util/log.ts';

export type UsageUpdate = {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
};

export type BudgetTrackerOptions = {
  store: Store;
  publisher: EventPublisher;
  taskService: TaskService;
  clock: Pick<Clock, 'now'>;
  config: () => ConfigV1;
  logger: Logger;
};

type ThresholdFlags = {
  usd: boolean;
  tokens: boolean;
  duration: boolean;
};

export type TaskBudgetStatus = {
  taskId: string;
  totalCostUsd: number;
  totalTokens: number;
  elapsedSec: number;
  budgetUsd?: number;
  budgetTokens?: number;
  maxDurationSec?: number;
  warningEmitted: ThresholdFlags;
  exceededEmitted: ThresholdFlags;
};

export type BudgetTracker = {
  /** Consumes a usage report from a run, updates run row, recalculates task totals and enforces thresholds. */
  recordUsage(taskId: string, runId: string, usage: UsageUpdate): Promise<void>;
  /** Checks wall-clock duration against maxDurationSec. Returns false if exceeded. */
  checkWallClock(taskId: string): Promise<boolean>;
  /** Resets warning/exceeded state when a task resumes or budget is updated. */
  reset(taskId: string): void;
  /** Returns current budget status for a task. */
  getStatus(taskId: string): TaskBudgetStatus;
  dispose(): void;
};

export function createBudgetTracker(options: BudgetTrackerOptions): BudgetTracker {
  const { store, publisher, taskService, clock, config, logger } = options;

  const warnings = new Map<string, ThresholdFlags>();
  const exceeded = new Map<string, ThresholdFlags>();

  function getFlags(map: Map<string, ThresholdFlags>, taskId: string): ThresholdFlags {
    let flags = map.get(taskId);
    if (!flags) {
      flags = { usd: false, tokens: false, duration: false };
      map.set(taskId, flags);
    }
    return flags;
  }

  function calculateTotals(taskId: string): { totalCostUsd: number; totalTokens: number } {
    const runs = store.runs.listByTask(taskId);
    let totalCostUsd = 0;
    let totalTokens = 0;
    for (const r of runs) {
      if (r.costUsd !== undefined && !Number.isNaN(r.costUsd)) totalCostUsd += r.costUsd;
      if (r.inputTokens !== undefined && !Number.isNaN(r.inputTokens)) totalTokens += r.inputTokens;
      if (r.outputTokens !== undefined && !Number.isNaN(r.outputTokens)) totalTokens += r.outputTokens;
    }
    return {
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalTokens,
    };
  }

  async function checkWallClock(taskId: string): Promise<boolean> {
    const task = store.tasks.get(taskId);
    if (!task) return true;
    const maxDurationSec = task.budget?.maxDurationSec;
    if (maxDurationSec === undefined || maxDurationSec <= 0) return true;

    const now = clock.now();
    const elapsedSec = Math.max(0, Math.floor((now - task.createdAt) / 1000));
    const taskExceeded = getFlags(exceeded, taskId);

    if (elapsedSec >= maxDurationSec) {
      if (!taskExceeded.duration) {
        taskExceeded.duration = true;
        publisher.transact((append) => {
          append({
            taskId,
            type: 'budget.exceeded',
            ts: now,
            payload: { metric: 'duration', current: elapsedSec, limit: maxDurationSec },
          });
        });
        try {
          await taskService.transitionTask(taskId, 'paused', 'budget_exceeded: duration', {
            metric: 'duration',
            current: elapsedSec,
            limit: maxDurationSec,
          });
        } catch (e) {
          logger.warn('could not pause task on wall-clock budget exceeded', { taskId, error: String(e) });
        }
      }
      return false;
    }
    return true;
  }

  async function checkLimits(taskId: string): Promise<void> {
    if (!(await checkWallClock(taskId))) return;

    const task = store.tasks.get(taskId);
    if (!task) return;

    const limits = config().limits;
    const budgetUsd = task.budget?.maxUsd ?? limits?.taskBudgetUsd;
    const budgetTokens = task.budget?.maxTokens ?? limits?.taskMaxTokens;

    const { totalCostUsd, totalTokens } = calculateTotals(taskId);
    const now = clock.now();
    const taskWarnings = getFlags(warnings, taskId);
    const taskExceeded = getFlags(exceeded, taskId);

    // 1. USD check
    if (budgetUsd !== undefined && budgetUsd > 0) {
      if (totalCostUsd >= budgetUsd) {
        if (!taskExceeded.usd) {
          taskExceeded.usd = true;
          publisher.transact((append) => {
            append({
              taskId,
              type: 'budget.exceeded',
              ts: now,
              payload: { metric: 'usd', current: totalCostUsd, limit: budgetUsd },
            });
          });
          try {
            await taskService.transitionTask(taskId, 'paused', 'budget_exceeded: usd', {
              metric: 'usd',
              current: totalCostUsd,
              limit: budgetUsd,
            });
          } catch (e) {
            logger.warn('could not pause task on budget exceeded (usd)', { taskId, error: String(e) });
          }
          return;
        }
      } else if (totalCostUsd >= 0.8 * budgetUsd && !taskWarnings.usd) {
        taskWarnings.usd = true;
        const percent = Math.round((totalCostUsd / budgetUsd) * 100);
        publisher.transact((append) => {
          append({
            taskId,
            type: 'budget.warning',
            ts: now,
            payload: { metric: 'usd', current: totalCostUsd, limit: budgetUsd, percent },
          });
        });
      }
    }

    // 2. Tokens check
    if (budgetTokens !== undefined && budgetTokens > 0) {
      if (totalTokens >= budgetTokens) {
        if (!taskExceeded.tokens) {
          taskExceeded.tokens = true;
          publisher.transact((append) => {
            append({
              taskId,
              type: 'budget.exceeded',
              ts: now,
              payload: { metric: 'tokens', current: totalTokens, limit: budgetTokens },
            });
          });
          try {
            await taskService.transitionTask(taskId, 'paused', 'budget_exceeded: tokens', {
              metric: 'tokens',
              current: totalTokens,
              limit: budgetTokens,
            });
          } catch (e) {
            logger.warn('could not pause task on budget exceeded (tokens)', { taskId, error: String(e) });
          }
          return;
        }
      } else if (totalTokens >= 0.8 * budgetTokens && !taskWarnings.tokens) {
        taskWarnings.tokens = true;
        const percent = Math.round((totalTokens / budgetTokens) * 100);
        publisher.transact((append) => {
          append({
            taskId,
            type: 'budget.warning',
            ts: now,
            payload: { metric: 'tokens', current: totalTokens, limit: budgetTokens, percent },
          });
        });
      }
    }
  }

  return {
    async recordUsage(taskId: string, runId: string, usage: UsageUpdate): Promise<void> {
      store.runs.update(runId, {
        ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      });
      await checkLimits(taskId);
    },

    checkWallClock,

    reset(taskId: string): void {
      warnings.delete(taskId);
      exceeded.delete(taskId);
    },

    getStatus(taskId: string): TaskBudgetStatus {
      const task = store.tasks.get(taskId);
      const limits = config().limits;
      const budgetUsd = task?.budget?.maxUsd ?? limits?.taskBudgetUsd;
      const budgetTokens = task?.budget?.maxTokens ?? limits?.taskMaxTokens;
      const maxDurationSec = task?.budget?.maxDurationSec;

      const { totalCostUsd, totalTokens } = calculateTotals(taskId);
      const now = clock.now();
      const elapsedSec = task ? Math.max(0, Math.floor((now - task.createdAt) / 1000)) : 0;

      return {
        taskId,
        totalCostUsd,
        totalTokens,
        elapsedSec,
        budgetUsd,
        budgetTokens,
        maxDurationSec,
        warningEmitted: { ...getFlags(warnings, taskId) },
        exceededEmitted: { ...getFlags(exceeded, taskId) },
      };
    },

    dispose(): void {
      warnings.clear();
      exceeded.clear();
    },
  };
}
