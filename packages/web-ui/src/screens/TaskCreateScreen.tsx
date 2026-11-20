import React, { useState } from 'react';
import type { AgentInfo, TaskMode } from '@orchestra/protocol';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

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
  const [planner, setPlanner] = useState('');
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
        plannerAgent: planner || undefined,
      });
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  };

  const plannerAgents = agents.filter((a) => a.roles.includes('planner'));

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

        {plannerAgents.length > 0 && (
          <div className="space-y-1.5">
            <label className="block font-medium text-neutral-200">{t.plannerLabel}</label>
            <select
              value={planner}
              onChange={(e) => setPlanner(e.target.value)}
              className="w-full px-3 py-2 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-blue-500"
            >
              <option value="">(Default planner role)</option>
              {plannerAgents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id} ({a.transport})
                </option>
              ))}
            </select>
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
