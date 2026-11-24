import React, { useState } from 'react';
import type { AgentInfo, RunKind, TaskRecord, TaskState } from '@orchestra/protocol';
import { AgentModelPicker, pinOf, selectableAgents } from './AgentModelPicker.tsx';
import type { PickerValue } from './AgentModelPicker.tsx';
import { Button } from './Button.tsx';
import { Modal } from './Modal.tsx';
import { failReasonText } from './task-status.ts';
import { budgetPrefill, canResume, formatBudgetAmount, parseAmount, resumeBudget } from './TaskControls.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { BudgetMetric, ContinueOptions, ContinueResult, PauseInfo } from '../store/types.ts';

type Need = Exclude<ContinueResult, { ok: true }>;

/** What the dialog asks for: the pins and the planner (before the first call) or what the core said it needs. */
export type ContinueStep = { need: 'pins' } | { need: 'planner' } | Need;

/** The run kinds in the order the pins step lists them (the web bundle cannot import the protocol's runtime list). */
export const KIND_ORDER: readonly RunKind[] = ['plan', 'implement', 'review', 'fix', 'integrate_fix'];

/** The run kinds the task has a stored pin for, in a fixed order. */
function pinnedKinds(models: TaskRecord['models']): RunKind[] {
  return KIND_ORDER.filter((kind) => models?.[kind] !== undefined);
}

/** Failure points that re-plan, so the user may pick another planner before Continue runs. */
const PLANNING_STATES: readonly TaskState[] = ['draft', 'planning'];

/** Whether Continue asks for a planner before it calls the core. */
export function needsPlanner(task: Pick<TaskRecord, 'failedFrom'> | undefined): boolean {
  return task?.failedFrom !== undefined && PLANNING_STATES.includes(task.failedFrom);
}

/**
 * The first question Continue asks before it calls the core: the task's model pins (keep or unpin), else the planner
 * (a failure that re-plans), else none: the call runs at once.
 */
export function firstContinueStep(
  task: Pick<TaskRecord, 'failedFrom' | 'models'> | undefined,
): ContinueStep | undefined {
  if (pinnedKinds(task?.models).length > 0) return { need: 'pins' };
  return needsPlanner(task) ? { need: 'planner' } : undefined;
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

/**
 * What the planner picker starts on: the task's own planner when it can still plan (with its plan pin's model while
 * that pin is for the same agent), else the default planner role (undefined).
 */
export function defaultPlanner(
  task: Pick<TaskRecord, 'plannerAgent' | 'models'> | undefined,
  agents: AgentInfo[],
): PickerValue {
  const own = task?.plannerAgent;
  if (own === undefined || !selectableAgents(agents, 'planner').some((a) => a.id === own)) return undefined;
  const pin = task?.models?.plan;
  return { agent: own, model: pin && (pin.agent === undefined || pin.agent === own) ? pin.model : '' };
}

/**
 * The model of the task's stored `plan` pin when continuing with `planner` and no model keeps it: the core drops that
 * pin only for another planner (`TaskService.continueTask`), so "(Default model)" would not be what runs.
 */
export function keptPlanModel(
  task: Pick<TaskRecord, 'models'> | undefined,
  planner: PickerValue,
  cleared: readonly RunKind[] = [],
): string | undefined {
  if (cleared.includes('plan')) return undefined;
  const pin = task?.models?.plan;
  return pin?.agent !== undefined && pin.agent === planner?.agent ? pin.model : undefined;
}

/** The dialog to show after a Continue: one already open (another task's, or a step of its own) stays. */
export function openContinueDialog<T extends { taskId: string }>(current: T | null, next: T): T {
  return current ?? next;
}

/**
 * The options of the next `task.continue` call, on top of what earlier steps already chose: the pins step adds the kinds
 * to unpin (`clearModels`, left out when none), the planner step adds the planner (and its `plan` pin only when a
 * model was chosen: a new planner alone makes the core drop the old pin), the main-repo step the confirmation, the
 * budget step the raised limit.
 */
export function continueOptions(
  base: ContinueOptions,
  step: ContinueStep,
  input: { planner: PickerValue; budget: string; clear?: readonly RunKind[] },
): ContinueOptions {
  switch (step.need) {
    case 'pins':
      return input.clear && input.clear.length > 0 ? { ...base, clearModels: [...input.clear] } : base;
    case 'planner': {
      const { planner } = input;
      if (!planner?.agent) return base;
      const plan = pinOf(planner);
      if (!plan) return { ...base, plannerAgent: planner.agent };
      // A plan pin chosen anew replaces the stored one, and the core refuses a kind that is both cleared and pinned.
      const { clearModels, ...rest } = base;
      const stillCleared = clearModels?.filter((kind) => kind !== 'plan') ?? [];
      return {
        ...rest,
        ...(stillCleared.length > 0 ? { clearModels: stillCleared } : {}),
        plannerAgent: planner.agent,
        models: { ...base.models, plan },
      };
    }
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
  clear = [],
  onClearChange = () => {},
  busy,
  onSubmit,
  onClose,
  t,
}: {
  step: ContinueStep;
  task?: Pick<TaskRecord, 'failedReason' | 'createdAt'> & Partial<Pick<TaskRecord, 'title' | 'models'>>;
  agents: AgentInfo[];
  planner: PickerValue;
  onPlannerChange: (value: PickerValue) => void;
  budget: string;
  onBudgetChange: (value: string) => void;
  /** The run kinds whose pin the pins step unpins. */
  clear?: RunKind[];
  onClearChange?: (kind: RunKind, cleared: boolean) => void;
  busy: boolean;
  onSubmit: () => void;
  onClose: () => void;
  t: TranslationDict;
}): React.ReactElement {
  const budgetOk =
    step.need !== 'budget' || canResume(budgetPause(step), parseAmount(budget), task?.createdAt, Date.now());
  const reason = task?.failedReason ? failReasonText(task.failedReason, t) : undefined;
  const keptModel = keptPlanModel(task, planner, clear);

  return (
    <Modal title={t.continueDialogTitle} isOpen onClose={onClose} maxWidth="max-w-md">
      <div data-testid={TESTIDS.continueDialog} className="min-w-0 space-y-3 text-xs text-neutral-300">
        {task?.title && (
          <p data-testid={TESTIDS.continueTaskTitle} className="min-w-0 [overflow-wrap:anywhere] font-medium text-neutral-100">
            {task.title}
          </p>
        )}
        {reason && step.need !== 'missing_branches' && (
          <p className="min-w-0 [overflow-wrap:anywhere] text-amber-300">{reason}</p>
        )}

        {step.need === 'pins' && (
          <fieldset className="min-w-0 space-y-2">
            <legend className="mb-1 font-medium text-neutral-100">{t.pinsTitle}</legend>
            {pinnedKinds(task?.models).map((kind) => {
              const pin = task?.models?.[kind];
              const cleared = clear.includes(kind);
              return (
                <div
                  key={kind}
                  data-testid={TESTIDS.continuePin(kind)}
                  className="min-w-0 space-y-1 rounded border border-neutral-800 px-2 py-1.5"
                >
                  <p className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="text-neutral-400">{kind}</span>{' '}
                    <span className="font-mono text-neutral-100">
                      {pin?.agent ? `${pin.agent} / ${pin.model}` : pin?.model}
                    </span>
                  </p>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                    <label className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name={`pin-${kind}`}
                        checked={!cleared}
                        onChange={() => onClearChange(kind, false)}
                        data-testid={TESTIDS.continuePinKeep(kind)}
                      />
                      <span>{t.pinKeep}</span>
                    </label>
                    <label className="flex min-w-0 items-center gap-1.5">
                      <input
                        type="radio"
                        name={`pin-${kind}`}
                        checked={cleared}
                        onChange={() => onClearChange(kind, true)}
                        data-testid={TESTIDS.continuePinClear(kind)}
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{t.pinClear}</span>
                    </label>
                  </div>
                </div>
              );
            })}
          </fieldset>
        )}

        {step.need === 'planner' && (
          <div className="min-w-0 space-y-1.5">
            <span className="block">{t.continuePlannerHint}</span>
            <AgentModelPicker
              agents={agents}
              role="planner"
              value={planner}
              onChange={onPlannerChange}
              t={t}
              name="continue"
              {...(keptModel !== undefined ? { defaultModelLabel: t.pickerKeepModel.replace('{model}', () => keptModel) } : {})}
            />
          </div>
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
  const [planner, setPlanner] = useState<PickerValue>(() => defaultPlanner(task, agents));
  const [clear, setClear] = useState<RunKind[]>([]);
  // Until the user types, the budget input shows the pre-filled raised limit of the current budget need.
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const budget =
    typed ?? (step.need === 'budget' ? String(budgetPrefill(budgetPause(step), task?.createdAt)) : '');

  const submit = async () => {
    const options = continueOptions(chosen, step, { planner, budget, clear });
    setChosen(options);
    if (step.need === 'pins' && needsPlanner(task)) {
      // The planner step starts without the model of a plan pin the user just unpinned.
      if (clear.includes('plan')) setPlanner((cur) => (cur ? { agent: cur.agent, model: '' } : cur));
      setStep({ need: 'planner' });
      return;
    }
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
      clear={clear}
      onClearChange={(kind, cleared) =>
        setClear((cur) => (cleared ? (cur.includes(kind) ? cur : [...cur, kind]) : cur.filter((k) => k !== kind)))
      }
      busy={busy}
      onSubmit={() => void submit()}
      onClose={onClose}
      t={t}
    />
  );
}
