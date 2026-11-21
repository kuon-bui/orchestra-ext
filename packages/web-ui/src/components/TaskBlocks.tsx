import React from 'react';
import type { PlanRecord, TaskRecord } from '@orchestra/protocol';
import { ActivityLog } from './ActivityLog.tsx';
import { Badge } from './Badge.tsx';
import { Button } from './Button.tsx';
import { SubtaskActions } from './SubtaskActions.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { TaskTimeline } from '../store/timeline.ts';

// The blocks of the task screen below its header: the plan, one per subtask, the integration.

export const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

export type Actions = {
  onCancelRun: (runId: string) => void;
  onOpenPermission: (requestId: string) => void;
};

export const SECTION = 'min-w-0 space-y-2 rounded-lg border border-neutral-800 bg-neutral-900 p-3';
export const HEADING = 'text-[11px] font-semibold uppercase tracking-wide text-neutral-400';

export function PlanSummary({ plan, t }: { plan: PlanRecord; t: TranslationDict }): React.ReactElement {
  const who = plan.approvedByName ?? plan.approvedByKind;
  return (
    <div className="min-w-0 space-y-1.5 text-neutral-300">
      <p className="[overflow-wrap:anywhere]">{plan.body.summary}</p>
      <ul className="space-y-1">
        {plan.body.subtasks.map((s) => (
          <li key={s.key} className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-mono font-bold text-blue-400">{s.key}</span> {s.title}
            {s.paths.length > 0 && (
              <span className="block font-mono text-neutral-500">{s.paths.join(', ')}</span>
            )}
          </li>
        ))}
      </ul>
      {plan.body.verify && plan.body.verify.length > 0 && (
        <p className="min-w-0 [overflow-wrap:anywhere]">
          {t.verifyCommands}: <span className="font-mono">{plan.body.verify.join(' && ')}</span>
        </p>
      )}
      {plan.status === 'approved' && (
        <p className="text-neutral-400">{who ? fill(t.planApprovedBy, { who }) : t.planAutoApproved}</p>
      )}
    </div>
  );
}

/** Integration: the verify result, the failing command and its log, the integrate_fix runs and the way to the result. */
export function IntegrationBlock({
  task,
  timeline,
  onOpenResult,
  actions,
  t,
}: {
  task: TaskRecord;
  timeline: TaskTimeline;
  onOpenResult: () => void;
  actions: Actions;
  t: TranslationDict;
}): React.ReactElement | null {
  const { runs, result } = timeline.integration;
  const reviewing = task.state === 'awaiting_user_review';
  if (runs.length === 0 && !result && !task.integration && task.state !== 'integrating' && !reviewing)
    return null;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const reason = text(result?.['reason']) ?? task.integration?.verifyBlocked;
  const failed = text(result?.['failed']);
  const logPath = text(result?.['logPath']);
  const verdict = reason
    ? { text: fill(t.verifyNotRun, { reason }), className: 'text-amber-300' }
    : result?.['ok'] === true
      ? { text: t.verifyPassed, className: 'text-emerald-400' }
      : result || task.integration?.verifyFailed
        ? { text: t.verifyFailedText, className: 'text-rose-300' }
        : undefined;
  return (
    <section data-testid={TESTIDS.integrationBlock} className={SECTION}>
      <h3 className={HEADING}>{t.integrationBlock}</h3>
      {verdict && <p className={`font-semibold ${verdict.className}`}>{verdict.text}</p>}
      {failed && (
        <p className="min-w-0 [overflow-wrap:anywhere]">
          {t.failingCommand}: <span className="font-mono text-rose-300">{failed}</span>
        </p>
      )}
      {logPath && (
        <p className="min-w-0 [overflow-wrap:anywhere] text-neutral-400">
          {t.verifyLog}: <span className="font-mono">{logPath}</span>
        </p>
      )}
      {runs.length > 0 && (
        <>
          <p className="text-neutral-400">{fill(t.integrateFixCount, { n: String(runs.length) })}</p>
          <ActivityLog blocks={runs} {...actions} t={t} />
        </>
      )}
      {reviewing && (
        <Button size="sm" variant="primary" data-testid={TESTIDS.openResult} onClick={onOpenResult}>
          {t.result}
        </Button>
      )}
    </section>
  );
}

/** One subtask: who implements and reviews it, which round, the log of its runs, the review decision, its actions. */
export function SubtaskBlock({
  block: { subtask, runs, review },
  actions,
  onRetry,
  onSkip,
  onReassign,
  t,
}: {
  block: TaskTimeline['subtasks'][number];
  actions: Actions;
  onRetry: (subtaskId: string) => void;
  onSkip: (subtaskId: string, reason?: string) => void;
  onReassign: (subtaskId: string, agentId: string) => void;
  t: TranslationDict;
}): React.ReactElement {
  const implementer =
    runs.filter((b) => b.run.kind === 'implement' || b.run.kind === 'fix').at(-1)?.run.agentId ??
    subtask.assignedAgent;
  const reviewer = runs.filter((b) => b.run.kind === 'review').at(-1)?.run.agentId;
  return (
    <section data-testid={TESTIDS.subtaskBlock(subtask.key)} className={SECTION}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <span className="font-mono font-bold text-blue-400">{subtask.key}</span>
        <span className="min-w-0 text-neutral-200 [overflow-wrap:anywhere]">{subtask.title}</span>
        <Badge
          variant={subtask.state === 'failed' ? 'error' : subtask.state === 'merged' ? 'merged' : 'default'}
        >
          {subtask.state}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-neutral-400">
        {implementer && <span>{fill(t.implementedBy, { agent: implementer })}</span>}
        {reviewer && <span>{fill(t.reviewedBy, { agent: reviewer })}</span>}
        <span>{fill(t.roundN, { n: String(subtask.reviewRound + 1) })}</span>
      </div>
      <ActivityLog blocks={runs} {...actions} t={t} />
      {review && (
        <div data-testid={TESTIDS.subtaskReview(subtask.key)} className="min-w-0 space-y-1">
          <Badge variant={review.verdict === 'approve' ? 'success' : 'error'}>
            {fill(t.reviewDecision, { verdict: review.verdict })}
          </Badge>
          {review.body.summary && (
            <p className="text-neutral-300 [overflow-wrap:anywhere]">{review.body.summary}</p>
          )}
          {review.body.issues.length > 0 && (
            <ul className="space-y-0.5 text-neutral-400">
              {review.body.issues.map((issue, i) => (
                <li key={i} className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-semibold">{issue.severity}</span>
                  {issue.path && <span className="font-mono"> {issue.path}</span>}: {issue.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <SubtaskActions subtask={subtask} onRetry={onRetry} onSkip={onSkip} onReassign={onReassign} t={t} />
    </section>
  );
}
