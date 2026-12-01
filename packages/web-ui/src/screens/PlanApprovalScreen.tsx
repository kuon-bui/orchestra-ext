import React, { useState } from 'react';
import type { ModelSource, PlanForecast, PlanSubtaskV1, PlanV1, TaskRecord } from '@orchestra/protocol';
import { findVagueBriefs } from '@orchestra/protocol/brief';
import type { BriefWarningReason } from '@orchestra/protocol/brief';
import { Badge } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

export type FileOverlap = {
  file: string;
  subtasks: string[];
};

function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const cleanA = a.replace(/\/\*\*?$/, '');
  const cleanB = b.replace(/\/\*\*?$/, '');
  if (a.includes('*') && (b === cleanA || b.startsWith(`${cleanA}/`))) return true;
  if (b.includes('*') && (a === cleanB || a.startsWith(`${cleanB}/`))) return true;
  return false;
}

export function checkFileScopeOverlap(subtasks: PlanSubtaskV1[]): FileOverlap[] {
  const overlaps: FileOverlap[] = [];
  const checkedPairs = new Set<string>();

  for (let i = 0; i < subtasks.length; i++) {
    for (let j = i + 1; j < subtasks.length; j++) {
      const s1 = subtasks[i]!;
      const s2 = subtasks[j]!;
      for (const p1 of s1.paths ?? []) {
        for (const p2 of s2.paths ?? []) {
          if (pathsOverlap(p1, p2)) {
            const label = p1 === p2 ? p1 : `${p1} ∩ ${p2}`;
            const pairKey = `${s1.key}-${s2.key}:${label}`;
            if (!checkedPairs.has(pairKey)) {
              checkedPairs.add(pairKey);
              overlaps.push({
                file: label,
                subtasks: [s1.key, s2.key],
              });
            }
          }
        }
      }
    }
  }

  return overlaps;
}

const SOURCE_LABEL = {
  task: 'forecastSourceTask',
  plan: 'forecastSourcePlan',
  config: 'forecastSourceConfig',
  auto: 'forecastSourceAuto',
  default: 'forecastSourceDefault',
} as const satisfies Record<ModelSource, keyof TranslationDict>;

const BRIEF_REASON_LABEL = {
  empty_description: 'briefReasonEmptyDescription',
  no_paths: 'briefReasonNoPaths',
  vague_criterion: 'briefReasonVagueCriterion',
} as const satisfies Record<BriefWarningReason, keyof TranslationDict>;

/** One row per subtask: the complexity the core read, the tier it maps to, the model it expects and why. */
function ForecastList({ rows, t }: { rows: PlanForecast[]; t: TranslationDict }): React.ReactElement {
  return (
    <div className="p-3 bg-neutral-900 border border-neutral-800 rounded-md space-y-2">
      <h4 className="text-xs font-semibold text-neutral-300">{t.forecastTitle}</h4>
      <ul className="space-y-1.5">
        {rows.map((row) => (
          <li
            key={row.key}
            data-testid={TESTIDS.forecastRow(row.key)}
            className="min-w-0 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-neutral-300"
          >
            <span className="font-mono font-bold text-blue-400">{row.key}</span>
            <span>
              {t.forecastComplexity}: <span className="text-neutral-100">{row.complexity}</span>
            </span>
            {row.tier && (
              <span>
                {t.forecastTier}: <span className="text-neutral-100">{row.tier}</span>
              </span>
            )}
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {t.forecastModel}:{' '}
              {row.model ? (
                <span className="font-mono text-neutral-100">{row.model}</span>
              ) : (
                <span className="text-neutral-500">{t.forecastNoModel}</span>
              )}
            </span>
            {row.modelSource && (
              <span>
                {t.forecastSource}: <span className="text-neutral-100">{t[SOURCE_LABEL[row.modelSource]]}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PlanApprovalScreen({
  task,
  plan,
  version,
  onApprove,
  onEdit,
  forecast = [],
  t,
}: {
  task: TaskRecord;
  plan: PlanV1;
  version: number;
  onApprove: () => Promise<void>;
  onEdit: () => void;
  /** `plan.forecast` of this version; empty on an older core, and then nothing is shown. */
  forecast?: PlanForecast[];
  t: TranslationDict;
}): React.ReactElement {
  const [approving, setApproving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const overlaps = checkFileScopeOverlap(plan.subtasks);
  const vagueBriefs = findVagueBriefs(plan);

  const handleApprove = async () => {
    setApproving(true);
    setErr(null);
    try {
      await onApprove();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : String(e));
      setApproving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-neutral-800">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-neutral-100">{t.plan}</h2>
            <Badge variant="info">v{version}</Badge>
          </div>
          <p className="text-xs text-neutral-400 mt-0.5 [overflow-wrap:anywhere]">Task: {task.title}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={onEdit} disabled={approving}>
            {t.editPlanBtn}
          </Button>
          <Button
            variant="primary"
            data-testid={TESTIDS.planApprove}
            onClick={handleApprove}
            disabled={approving}
          >
            {approving ? t.loading : t.approvePlanBtn}
          </Button>
        </div>
      </div>

      {err && (
        <div className="p-3 text-xs bg-rose-950/60 border border-rose-800 text-rose-300 rounded">
          {err}
        </div>
      )}

      {overlaps.length > 0 && (
        <div className="p-4 bg-amber-950/40 border border-amber-800 rounded-lg space-y-2">
          <div className="flex items-center gap-2 text-amber-300 text-xs font-semibold">
            <span>⚠️</span>
            <span>{t.overlapWarning}</span>
          </div>
          <p className="text-xs text-amber-200/80">{t.overlapDesc}</p>
          <div className="space-y-1">
            {overlaps.map((o) => (
              <div key={o.file} className="min-w-0 text-xs text-amber-300 font-mono flex flex-wrap items-baseline gap-x-2">
                <span className="font-bold">[{o.subtasks.join(', ')}]</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{o.file}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {vagueBriefs.length > 0 && (
        <div
          data-testid={TESTIDS.planBriefWarnings}
          className="p-4 bg-amber-950/40 border border-amber-800 rounded-lg space-y-2"
        >
          <div className="flex items-center gap-2 text-amber-300 text-xs font-semibold">
            <span>⚠️</span>
            <span>{t.briefWarning}</span>
          </div>
          <p className="text-xs text-amber-200/80">{t.briefDesc}</p>
          <ul className="space-y-1">
            {vagueBriefs.map((w, i) => (
              <li
                key={`${w.key}-${w.field}-${i}`}
                className="min-w-0 text-xs text-amber-300 flex flex-wrap items-baseline gap-x-2"
              >
                <span className="font-mono font-bold">[{w.key}]</span>
                <span className="font-mono">{w.field}</span>
                {w.text !== undefined && (
                  <span className="min-w-0 [overflow-wrap:anywhere]">&quot;{w.text}&quot;</span>
                )}
                <span className="text-amber-200/80">— {t[BRIEF_REASON_LABEL[w.reason]]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {plan.summary && (
        <div className="p-3 bg-neutral-900 border border-neutral-800 rounded-md">
          <h4 className="text-xs font-semibold text-neutral-300 mb-1">{t.planGoal}</h4>
          <p className="text-xs text-neutral-200 [overflow-wrap:anywhere]">{plan.summary}</p>
        </div>
      )}

      {forecast.length > 0 && <ForecastList rows={forecast} t={t} />}

      {/* A wide table scrolls sideways inside its rounded border; the columns keep a readable width. */}
      <div
        data-testid={TESTIDS.planTable}
        className="min-w-0 max-w-full border border-neutral-800 rounded-lg overflow-x-auto bg-neutral-900"
      >
        <table className="w-full min-w-[40rem] text-left text-xs border-collapse">
          <thead>
            <tr className="bg-neutral-800/60 border-b border-neutral-800 text-neutral-300">
              <th className="p-3 font-medium w-16 whitespace-nowrap">{t.subtaskKey}</th>
              <th className="p-3 font-medium whitespace-nowrap">{t.subtaskTitle}</th>
              <th className="p-3 font-medium whitespace-nowrap">{t.subtaskPaths}</th>
              <th className="p-3 font-medium w-28 whitespace-nowrap">{t.subtaskDeps}</th>
              <th className="p-3 font-medium w-32 whitespace-nowrap">{t.subtaskAgent}</th>
              <th className="p-3 font-medium whitespace-nowrap">{t.subtaskCriteria}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-800 text-neutral-200">
            {plan.subtasks.map((s) => (
              <tr key={s.key} className="hover:bg-neutral-800/30">
                <td className="p-3 font-mono font-bold text-blue-400">{s.key}</td>
                <td className="p-3">
                  <div className="font-medium text-neutral-100">{s.title}</div>
                  {s.description && (
                    <div className="text-neutral-400 text-xs mt-0.5">{s.description}</div>
                  )}
                </td>
                <td className="p-3 font-mono text-neutral-300">
                  {s.paths?.join(', ') || t.none}
                </td>
                <td className="p-3 font-mono text-neutral-400">
                  {s.dependsOn?.join(', ') || t.none}
                </td>
                <td className="p-3 text-neutral-300">
                  {s.preferredAgent ? (
                    <Badge variant="default">{s.preferredAgent}</Badge>
                  ) : (
                    t.none
                  )}
                </td>
                <td className="p-3 text-neutral-300">
                  {s.acceptance?.join('; ') || t.none}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
