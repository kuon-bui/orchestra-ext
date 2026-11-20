import React from 'react';
import type { TaskState, TaskStep } from '@orchestra/protocol';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

export const TASK_STEPS: readonly TaskStep[] = ['plan', 'approve', 'implement', 'integrate', 'result'];

export type StepStatus = 'done' | 'current' | 'failed' | 'todo';

const STEP_LABEL: Record<TaskStep, 'stepPlan' | 'stepApprove' | 'stepImplement' | 'stepIntegrate' | 'stepResult'> = {
  plan: 'stepPlan',
  approve: 'stepApprove',
  implement: 'stepImplement',
  integrate: 'stepIntegrate',
  result: 'stepResult',
};

const STATUS_CLASSES: Record<StepStatus, string> = {
  done: 'bg-emerald-950/60 text-emerald-300 border-emerald-800',
  current: 'bg-blue-950/60 text-blue-300 border-blue-600 font-semibold',
  failed: 'bg-rose-950/60 text-rose-300 border-rose-700 font-semibold',
  todo: 'bg-neutral-900 text-neutral-500 border-neutral-800',
};

/** Where each cell stands: the ones before `step` are done, `step` is current (failed if the task failed), none runs once cancelled. */
export function stepStatus(cell: TaskStep, step: TaskStep, state: TaskState): StepStatus {
  const at = TASK_STEPS.indexOf(cell);
  const now = TASK_STEPS.indexOf(step);
  if (at < now) return 'done';
  if (at > now || state === 'cancelled') return 'todo';
  return state === 'failed' ? 'failed' : 'current';
}

/** The five steps of a task as a row of cells; fits a ~340px sidebar (labels truncate rather than wrap). */
export function StepBar({
  step,
  state,
  t,
  taskId,
}: {
  step: TaskStep;
  state: TaskState;
  t: TranslationDict;
  /** Names the test ids; without it the bar renders none. */
  taskId?: string;
}): React.ReactElement {
  return (
    <div
      data-testid={taskId ? TESTIDS.taskStepBar(taskId) : undefined}
      className="grid grid-cols-5 gap-1 text-center text-[10px] leading-tight"
    >
      {TASK_STEPS.map((cell) => {
        const status = stepStatus(cell, step, state);
        return (
          <div
            key={cell}
            data-testid={taskId ? TESTIDS.taskStep(taskId, cell) : undefined}
            data-status={status}
            title={t[STEP_LABEL[cell]]}
            aria-current={status === 'current' ? 'step' : undefined}
            className={`min-w-0 truncate rounded border px-0.5 py-0.5 ${STATUS_CLASSES[status]}`}
          >
            {t[STEP_LABEL[cell]]}
          </div>
        );
      })}
    </div>
  );
}
