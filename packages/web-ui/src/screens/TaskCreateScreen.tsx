import React, { useState } from 'react';
import type { AgentInfo, ModelPins, TaskMode } from '@orchestra/protocol';
import { AgentModelPicker, hasPinnableModels, pinOf, selectableAgents } from '../components/AgentModelPicker.tsx';
import type { PickerValue } from '../components/AgentModelPicker.tsx';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

/** The run kinds the Advanced section pins a model for, with the agent role that runs each. */
const ADVANCED_KINDS = [
  { kind: 'implement', role: 'implementer', label: 'runKindImplement' },
  { kind: 'review', role: 'reviewer', label: 'runKindReview' },
  { kind: 'fix', role: 'implementer', label: 'runKindFix' },
  { kind: 'integrate_fix', role: 'implementer', label: 'runKindIntegrateFix' },
] as const;

type AdvancedKind = (typeof ADVANCED_KINDS)[number]['kind'];

/**
 * What the pickers add to `task.create`: the planner agent, and the pins of the chosen models (the planner's as the
 * `plan` pin). An agent without a model is no pin; the default of everything adds nothing.
 */
export function pickedPins(
  planner: PickerValue,
  advanced: Partial<Record<AdvancedKind, PickerValue>>,
): { plannerAgent?: string; models?: ModelPins } {
  const models: ModelPins = {};
  const plan = pinOf(planner);
  if (plan) models.plan = plan;
  for (const { kind } of ADVANCED_KINDS) {
    const pin = pinOf(advanced[kind]);
    if (pin) models[kind] = pin;
  }
  return {
    ...(planner?.agent ? { plannerAgent: planner.agent } : {}),
    ...(Object.keys(models).length > 0 ? { models } : {}),
  };
}

export function TaskCreateScreen({
  onSubmit,
  onCancel,
  agents = [],
  initialDescription,
  t,
}: {
  onSubmit: (data: {
    title: string;
    description: string;
    mode: TaskMode;
    scope?: string[];
    plannerAgent?: string;
    models?: ModelPins;
  }) => Promise<void>;
  onCancel: () => void;
  agents?: AgentInfo[];
  /** Description filled in by the host (`host.prefillTask`); the title stays empty. */
  initialDescription?: string;
  t: TranslationDict;
}): React.ReactElement {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState(initialDescription ?? '');
  const [mode, setMode] = useState<TaskMode>('step');
  const [scopeText, setScopeText] = useState('');
  const [planner, setPlanner] = useState<PickerValue>(undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advanced, setAdvanced] = useState<Partial<Record<AdvancedKind, PickerValue>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) {
      setErr('Title and description are required.');
      return;
    }

    setSubmitting(true);
    setErr(null);
    try {
      const scope = scopeText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      await onSubmit({
        title: title.trim(),
        description: description.trim(),
        mode,
        scope: scope.length > 0 ? scope : undefined,
        ...pickedPins(planner, advanced),
      });
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  };

  const hasPlanners = selectableAgents(agents, 'planner', planner?.agent).length > 0;

  return (
    <div className="max-w-2xl mx-auto p-4 space-y-6">
      <div className="border-b border-neutral-800 pb-3">
        <h2 className="text-lg font-semibold text-neutral-100">{t.createTask}</h2>
      </div>

      {err && (
        <div className="p-3 text-xs bg-rose-950/60 border border-rose-800 text-rose-300 rounded">
          {err}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5 text-sm">
        <div className="space-y-1.5">
          <label className="block font-medium text-neutral-200">{t.titleLabel}</label>
          <input
            type="text"
            required
            maxLength={120}
            data-testid={TESTIDS.taskTitleInput}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t.titlePlaceholder}
            className="w-full px-3 py-2 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block font-medium text-neutral-200">{t.descriptionLabel}</label>
          <textarea
            required
            rows={5}
            data-testid={TESTIDS.taskDescriptionInput}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t.descriptionPlaceholder}
            className="w-full px-3 py-2 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-blue-500 font-mono text-xs"
          />
        </div>

        <div className="space-y-2">
          <label className="block font-medium text-neutral-200">{t.modeLabel}</label>
          <div className="grid grid-cols-2 gap-3" data-testid={TESTIDS.taskModeSelect}>
            <div
              data-testid={TESTIDS.taskModeOption('step')}
              onClick={() => setMode('step')}
              className={`p-3 rounded border cursor-pointer transition-all ${
                mode === 'step'
                  ? 'bg-neutral-800 border-blue-500 text-neutral-100'
                  : 'bg-neutral-900 border-neutral-800 text-neutral-400 hover:border-neutral-700'
              }`}
            >
              <div className="font-semibold text-xs mb-1">Step Mode</div>
              <div className="text-xs">{t.stepModeDesc}</div>
            </div>
            <div
              data-testid={TESTIDS.taskModeOption('auto')}
              onClick={() => setMode('auto')}
              className={`p-3 rounded border cursor-pointer transition-all ${
                mode === 'auto'
                  ? 'bg-neutral-800 border-blue-500 text-neutral-100'
                  : 'bg-neutral-900 border-neutral-800 text-neutral-400 hover:border-neutral-700'
              }`}
            >
              <div className="font-semibold text-xs mb-1">Auto Mode</div>
              <div className="text-xs">{t.autoModeDesc}</div>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="block font-medium text-neutral-200">{t.scopeLabel}</label>
          <textarea
            rows={2}
            value={scopeText}
            onChange={(e) => setScopeText(e.target.value)}
            placeholder={t.scopePlaceholder}
            className="w-full px-3 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-blue-500 font-mono text-xs"
          />
        </div>

        {hasPlanners && (
          <div className="space-y-1.5 min-w-0">
            <label className="block font-medium text-neutral-200">{t.plannerLabel}</label>
            <AgentModelPicker
              agents={agents}
              role="planner"
              value={planner}
              onChange={setPlanner}
              t={t}
              name="planner"
            />
          </div>
        )}

        {hasPinnableModels(agents) && (
        <div className="space-y-2 min-w-0">
          <button
            type="button"
            data-testid={TESTIDS.createAdvancedToggle}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}
            className="flex items-center gap-1.5 font-medium text-neutral-300 hover:text-neutral-100 cursor-pointer"
          >
            <span aria-hidden="true">{advancedOpen ? '▾' : '▸'}</span>
            <span>{t.advancedLabel}</span>
          </button>
          {advancedOpen && (
            <div
              data-testid={TESTIDS.createAdvanced}
              className="min-w-0 space-y-3 p-3 bg-neutral-900/60 border border-neutral-800 rounded-md"
            >
              <p className="text-xs text-neutral-400">{t.advancedHint}</p>
              {ADVANCED_KINDS.map(({ kind, role, label }) => (
                <div key={kind} className="space-y-1 min-w-0">
                  <div className="text-xs font-medium text-neutral-300">{t[label]}</div>
                  <AgentModelPicker
                    agents={agents}
                    role={role}
                    value={advanced[kind]}
                    onChange={(pin) => setAdvanced((prev) => ({ ...prev, [kind]: pin }))}
                    t={t}
                    name={kind}
                    requireModel
                  />
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-3 border-t border-neutral-800">
          <Button variant="ghost" onClick={onCancel} disabled={submitting}>
            {t.cancel}
          </Button>
          <Button variant="primary" type="submit" data-testid={TESTIDS.taskCreateSubmit} disabled={submitting}>
            {submitting ? t.loading : t.submitTask}
          </Button>
        </div>
      </form>
    </div>
  );
}
