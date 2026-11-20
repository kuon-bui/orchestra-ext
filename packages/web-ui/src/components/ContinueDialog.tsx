import React, { useState } from 'react';
import type { AgentInfo, TaskRecord, TaskState } from '@orchestra/protocol';
import { Button } from './Button.tsx';
import { Modal } from './Modal.tsx';
import { failReasonText } from './task-status.ts';
import { budgetPrefill, canResume, formatBudgetAmount, parseAmount, resumeBudget } from './TaskControls.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { BudgetMetric, ContinueOptions, ContinueResult, PauseInfo } from '../store/types.ts';

type Need = Exclude<ContinueResult, { ok: true }>;

/** What the dialog asks for: the planner (before the first call) or what the core said it needs. */
export type ContinueStep = { need: 'planner' } | Need;

/** Failure points that re-plan, so the user may pick another planner before Continue runs. */
const PLANNING_STATES: readonly TaskState[] = ['draft', 'planning'];

/** Whether Continue asks for a planner before it calls the core. */
export function needsPlanner(task: Pick<TaskRecord, 'failedFrom'> | undefined): boolean {
  return task?.failedFrom !== undefined && PLANNING_STATES.includes(task.failedFrom);
}

const INPUT_LABEL: Record<BudgetMetric, 'budgetInputUsd' | 'budgetInputTokens' | 'budgetInputDuration'> = {
  usd: 'budgetInputUsd',
  tokens: 'budgetInputTokens',
  duration: 'budgetInputDuration',
};

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

/** The pause-shaped view of a budget need, for the helpers of TaskControls. */
function budgetPause(step: Extract<ContinueStep, { need: 'budget' }>): PauseInfo {
  return { metric: step.metric, current: step.current, limit: step.limit };
}

/** The agents Continue may re-plan with: ready, with the planner role. */
export function plannerChoices(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((a) => a.roles.includes('planner') && a.health.ready);
}

/** The planner the select starts on: the task's own when it can still plan, else the default role (empty). */
export function defaultPlanner(task: Pick<TaskRecord, 'plannerAgent'> | undefined, agents: AgentInfo[]): string {
  const own = task?.plannerAgent;
  return own !== undefined && plannerChoices(agents).some((a) => a.id === own) ? own : '';
}

/**
 * The options of the next `task.continue` call, on top of what earlier steps already chose: the planner step adds the
 * planner, the main-repo step the confirmation, the budget step the raised limit.
 */
export function continueOptions(
  base: ContinueOptions,
  step: ContinueStep,
  input: { planner: string; budget: string },
): ContinueOptions {
  switch (step.need) {
    case 'planner':
      return input.planner ? { ...base, plannerAgent: input.planner } : base;
    case 'confirm_main_repo':
      return { ...base, confirmMainRepo: true };
    case 'budget': {
      const budget = resumeBudget(budgetPause(step), parseAmount(input.budget));
      return budget ? { ...base, budget } : base;
    }
    case 'missing_branches':
      return base;
  }
}

/** A list of paths or branch names; long names wrap inside a narrow sidebar instead of widening it. */
function NameList({ names, testid }: { names: string[]; testid?: (i: number) => string }): React.ReactElement {
  return (
    <ul className="max-h-40 overflow-y-auto space-y-0.5 font-mono text-neutral-300">
      {names.map((name, i) => (
        <li key={name} data-testid={testid?.(i)} className="min-w-0 [overflow-wrap:anywhere]">
          {name}
        </li>
      ))}
    </ul>
  );
}

/** The Continue dialog without state: the step, the planner select and the budget input's text come in as props. */
export function ContinueDialogView({
  step,
  task,
  agents,
  planner,
  onPlannerChange,
  budget,
  onBudgetChange,
  busy,
  onSubmit,
  onClose,
  t,
}: {
  step: ContinueStep;
  task?: Pick<TaskRecord, 'failedReason' | 'createdAt'>;
  agents: AgentInfo[];
  planner: string;
  onPlannerChange: (value: string) => void;
  budget: string;
  onBudgetChange: (value: string) => void;
  busy: boolean;
  onSubmit: () => void;
  onClose: () => void;
  t: TranslationDict;
}): React.ReactElement {
  const budgetOk =
    step.need !== 'budget' || canResume(budgetPause(step), parseAmount(budget), task?.createdAt, Date.now());
  const reason = task?.failedReason ? failReasonText(task.failedReason, t) : undefined;

  return (
    <Modal title={t.continueDialogTitle} isOpen onClose={onClose} maxWidth="max-w-md">
      <div data-testid={TESTIDS.continueDialog} className="min-w-0 space-y-3 text-xs text-neutral-300">
        {reason && step.need !== 'missing_branches' && (
          <p className="min-w-0 break-words text-amber-300">{reason}</p>
        )}

        {step.need === 'planner' && (
          <label className="block space-y-1.5">
            <span className="block">{t.continuePlannerHint}</span>
            <select
              value={planner}
              onChange={(e) => onPlannerChange(e.target.value)}
              data-testid={TESTIDS.continuePlanner}
              className="w-full min-w-0 px-2 py-1.5 bg-neutral-950 border border-neutral-700 rounded text-neutral-100"
            >
              <option value="">{t.continueDefaultPlanner}</option>
              {plannerChoices(agents).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id} ({a.transport})
                </option>
              ))}
            </select>
          </label>
        )}

        {step.need === 'confirm_main_repo' && (
          <div className="space-y-2">
            {step.changedFilesUnknown ? (
              <p>{t.continueChangedUnknown}</p>
            ) : step.changedFiles.length > 0 ? (
              <>
                <p>{t.continueChangedFiles}</p>
                <NameList names={step.changedFiles} testid={TESTIDS.continueChangedFile} />
              </>
            ) : null}
            <p className="text-neutral-100">{t.continueBaselineNote}</p>
          </div>
        )}

        {step.need === 'budget' && (
          <div className="space-y-2">
            <p>
              {fill(t.continueBudgetIntro, {
                current: formatBudgetAmount(step.metric, step.current, t),
                limit: formatBudgetAmount(step.metric, step.limit, t),
              })}
            </p>
            <label className="flex flex-wrap items-center gap-1.5 w-full">
              <span>{t[INPUT_LABEL[step.metric]]}</span>
              <input
                type="number"
                step="any"
                min={0}
                value={budget}
                onChange={(e) => onBudgetChange(e.target.value)}
                data-testid={TESTIDS.continueBudgetInput}
                className="w-24 px-2 py-0.5 bg-neutral-950 border border-neutral-700 rounded text-neutral-100 font-mono"
              />
            </label>
            {!budgetOk && (
              <p className="text-rose-300">
                {fill(t.budgetInputHint, { current: formatBudgetAmount(step.metric, step.current, t) })}
              </p>
            )}
          </div>
        )}

        {step.need === 'missing_branches' && (
          <div className="space-y-2">
            <p>{t.continueMissingBranches}</p>
            <NameList names={step.branches} />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-neutral-800">
          <Button size="sm" variant="ghost" data-testid={TESTIDS.continueClose} onClick={onClose}>
            {t.closeDialog}
          </Button>
          {step.need !== 'missing_branches' && (
            <Button
              size="sm"
              variant="primary"
              data-testid={step.need === 'confirm_main_repo' ? TESTIDS.continueConfirm : TESTIDS.continueSubmit}
              disabled={busy || !budgetOk}
              onClick={onSubmit}
            >
              {busy ? t.loading : step.need === 'confirm_main_repo' ? t.continueConfirm : t.continueTask}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

/**
 * Continue's follow-up questions. `onContinue` runs `task.continue` with the options and returns what the core still
 * needs (a need opens the next step), or undefined when the call ended: it succeeded, or it failed and the store
 * already raised the notice. Either way the dialog closes.
 */
export function ContinueDialog({
  taskId,
  task,
  agents,
  initial,
  onContinue,
  onClose,
  t,
}: {
  taskId: string;
  task?: TaskRecord;
  agents: AgentInfo[];
  initial: ContinueStep;
  onContinue: (taskId: string, options: ContinueOptions) => Promise<ContinueResult | undefined>;
  onClose: () => void;
  t: TranslationDict;
}): React.ReactElement {
  const [step, setStep] = useState<ContinueStep>(initial);
  const [chosen, setChosen] = useState<ContinueOptions>({});
  const [planner, setPlanner] = useState(() => defaultPlanner(task, agents));
  // Until the user types, the budget input shows the pre-filled raised limit of the current budget need.
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const budget =
    typed ?? (step.need === 'budget' ? String(budgetPrefill(budgetPause(step), task?.createdAt)) : '');

  const submit = async () => {
    const options = continueOptions(chosen, step, { planner, budget });
    setChosen(options);
    setBusy(true);
    try {
      const res = await onContinue(taskId, options);
      if (res && !res.ok) {
        setTyped(undefined);
        setStep(res);
        setBusy(false);
        return;
      }
    } catch {
      // The store already raised the notice.
    }
    onClose();
  };

  return (
    <ContinueDialogView
      step={step}
      task={task}
      agents={agents}
      planner={planner}
      onPlannerChange={setPlanner}
      budget={budget}
      onBudgetChange={setTyped}
      busy={busy}
      onSubmit={() => void submit()}
      onClose={onClose}
      t={t}
    />
  );
}
