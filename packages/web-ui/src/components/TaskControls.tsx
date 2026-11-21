import React, { useState } from 'react';
import type { TaskBudget, TaskState } from '@orchestra/protocol';
import { Button } from './Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { BudgetMetric, PauseInfo } from '../store/types.ts';

/** States a task can be paused from (the core's task.pause). */
export const PAUSABLE_STATES: readonly TaskState[] = ['planning', 'running', 'integrating'];

/** The TaskBudget field each budget metric is checked against (budget-tracker.ts). */
const BUDGET_FIELD: Record<BudgetMetric, keyof TaskBudget> = {
  usd: 'maxUsd',
  tokens: 'maxTokens',
  duration: 'maxDurationSec',
};

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

/** A budget pause has a metric; a user pause (or one we know nothing about) has none. */
export function isBudgetPause(pause: PauseInfo | undefined): pause is PauseInfo & { metric: BudgetMetric } {
  return pause?.metric !== undefined;
}

/** Dollars with cents (`$5.00`), or with the digits a sub-cent amount needs (`$0.015`, up to 6 decimals). */
function formatUsd(n: number): string {
  const cents = n * 100;
  if (Math.abs(cents - Math.round(cents)) < 1e-9) return `$${n.toFixed(2)}`;
  return `$${String(Number(n.toFixed(6)))}`;
}

/** An amount in the metric's own unit: `$5.88`, `12000 tokens`, `620 s`. */
export function formatBudgetAmount(metric: BudgetMetric, n: number, t: TranslationDict): string {
  if (metric === 'usd') return formatUsd(n);
  return fill(metric === 'tokens' ? t.unitTokens : t.unitSeconds, { n: String(n) });
}

/** The pause reason line, e.g. `Budget exceeded: $5.88 of $5.00` or `Paused by user`. */
export function pausedReasonText(pause: PauseInfo | undefined, t: TranslationDict): string {
  if (isBudgetPause(pause)) {
    return fill(t.pausedBudget, {
      current: pause.current !== undefined ? formatBudgetAmount(pause.metric, pause.current, t) : '?',
      limit: pause.limit !== undefined ? formatBudgetAmount(pause.metric, pause.limit, t) : '?',
    });
  }
  if (!pause?.reason) return t.pausedUnknown;
  if (pause.reason === 'user pause') return t.pausedByUser;
  return fill(t.pausedOther, { reason: pause.reason });
}

/**
 * The spend to beat. For a duration budget the core counts seconds since the task was created, and that clock keeps
 * running while the task is paused, so it is `max(current, floor((now - createdAt) / 1000))`; other metrics do not
 * move while paused.
 */
export function effectiveCurrent(
  pause: PauseInfo | undefined,
  createdAt?: number,
  now: number = Date.now(),
): number {
  const current = pause?.current ?? 0;
  if (pause?.metric !== 'duration' || createdAt === undefined) return current;
  return Math.max(current, Math.floor((now - createdAt) / 1000));
}

/**
 * The raised limit the budget input starts with: `ceil(current) + limit` (a $5.88 spend on a $5 budget gives $11),
 * so the task gets about one more budget's worth. Rounded to 6 decimals against float noise.
 */
export function budgetPrefill(pause: PauseInfo | undefined, createdAt?: number, now?: number): number {
  const raised = Math.ceil(effectiveCurrent(pause, createdAt, now)) + (pause?.limit ?? 0);
  return Math.round(raised * 1_000_000) / 1_000_000;
}

/**
 * Whether Resume may be sent. A budget pause needs a new limit above the current spend, or the core would pause the
 * task again at its next cost update; any other pause resumes as it is.
 */
export function canResume(pause: PauseInfo | undefined, value: number, createdAt?: number, now?: number): boolean {
  if (!isBudgetPause(pause)) return true;
  return Number.isFinite(value) && value > effectiveCurrent(pause, createdAt, now);
}

/** The `budget` of task.resume: the raised limit of the paused metric, nothing for a non-budget pause. */
export function resumeBudget(pause: PauseInfo | undefined, value: number): TaskBudget | undefined {
  if (!isBudgetPause(pause)) return undefined;
  return { [BUDGET_FIELD[pause.metric]]: value };
}

/** The text of the budget input as a number; an empty or non-numeric text is NaN. */
export function parseAmount(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text);
}

const INPUT_LABEL: Record<BudgetMetric, 'budgetInputUsd' | 'budgetInputTokens' | 'budgetInputDuration'> = {
  usd: 'budgetInputUsd',
  tokens: 'budgetInputTokens',
  duration: 'budgetInputDuration',
};

/** Pause/Resume controls of one task, without state: the budget input's text comes in as `value`. */
export function TaskControlsView({
  state,
  pause,
  createdAt,
  value,
  onValueChange,
  onPause,
  onResume,
  t,
}: {
  state: TaskState;
  pause?: PauseInfo;
  /** The task's creation time, for a duration budget (its clock keeps running while paused). */
  createdAt?: number;
  value: string;
  onValueChange: (value: string) => void;
  onPause: () => void;
  onResume: () => void;
  t: TranslationDict;
}): React.ReactElement | null {
  const pausable = PAUSABLE_STATES.includes(state);
  const paused = state === 'paused';
  if (!pausable && !paused) return null;
  const budget = paused && isBudgetPause(pause);
  // Paused, but why is not known yet (history is being replayed): a budget pause would need a budget, so wait.
  const loading = paused && pause === undefined;
  const now = Date.now();
  const valid = !loading && canResume(pause, parseAmount(value), createdAt, now);

  return (
    // Clicks here must not reach a task card's own click (select + navigate). Every part has its own full-width
    // row, so that nothing is pushed out of a narrow sidebar.
    <div
      data-testid={TESTIDS.taskControls}
      className="flex flex-col gap-1.5 w-full min-w-0 text-xs"
      onClick={(e) => e.stopPropagation()}
    >
      {paused && (
        <span data-testid={TESTIDS.taskPausedReason} className="min-w-0 text-amber-300 [overflow-wrap:anywhere]">
          {pausedReasonText(pause, t)}
        </span>
      )}
      {loading && <span className="text-neutral-400">{t.pauseInfoLoading}</span>}
      {budget && (
        <label className="flex flex-wrap items-center gap-1.5 w-full text-neutral-300">
          <span>{t[INPUT_LABEL[pause.metric]]}</span>
          <input
            type="number"
            step="any"
            min={0}
            value={value}
            onChange={(e) => onValueChange(e.target.value)}
            data-testid={TESTIDS.taskBudgetInput}
            className="w-24 px-2 py-0.5 bg-neutral-950 border border-neutral-700 rounded text-neutral-100 font-mono"
          />
        </label>
      )}
      {budget && !valid && (
        <span className="text-rose-300">
          {fill(t.budgetInputHint, {
            current: formatBudgetAmount(pause.metric, effectiveCurrent(pause, createdAt, now), t),
          })}
        </span>
      )}
      <div data-testid={TESTIDS.taskControlsActions} className="flex flex-wrap items-center gap-2 w-full">
        {pausable && (
          <Button size="sm" variant="outline" data-testid={TESTIDS.taskPause} onClick={onPause}>
            {t.pauseTask}
          </Button>
        )}
        {paused && (
          <Button size="sm" variant="primary" data-testid={TESTIDS.taskResume} disabled={!valid} onClick={onResume}>
            {t.resumeTask}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Pause while the task is planning/running/integrating; Resume while it is paused. After a budget pause Resume sends
 * the raised limit from the budget input, pre-filled with `budgetPrefill` and reset whenever a new pause arrives.
 */
export function TaskControls({
  taskId,
  state,
  pause,
  createdAt,
  onPause,
  onResume,
  t,
}: {
  taskId: string;
  state: TaskState;
  pause?: PauseInfo;
  createdAt?: number;
  onPause: (taskId: string) => void;
  onResume: (taskId: string, budget?: TaskBudget) => void;
  t: TranslationDict;
}): React.ReactElement | null {
  const prefill = String(budgetPrefill(pause, createdAt));
  const pauseKey = `${pause?.metric ?? ''}|${pause?.current ?? ''}|${pause?.limit ?? ''}`;
  const [value, setValue] = useState(prefill);
  const [shownPause, setShownPause] = useState(pauseKey);
  if (shownPause !== pauseKey) {
    // A new pause: start again from its own pre-filled limit.
    setShownPause(pauseKey);
    setValue(prefill);
  }

  return (
    <TaskControlsView
      state={state}
      pause={pause}
      createdAt={createdAt}
      value={value}
      onValueChange={setValue}
      onPause={() => onPause(taskId)}
      onResume={() => onResume(taskId, resumeBudget(pause, parseAmount(value)))}
      t={t}
    />
  );
}
