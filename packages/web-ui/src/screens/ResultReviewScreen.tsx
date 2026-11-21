import React, { useState } from 'react';
import type { DiffEntry, ReviewDecision, TaskBudget, TaskDetail } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { SubtaskActions } from '../components/SubtaskActions.tsx';
import { TaskControls } from '../components/TaskControls.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { PauseInfo } from '../store/types.ts';

export function ResultReviewScreen({
  detail,
  diffs,
  onDecide,
  onOpenDiff,
  onOpenFile,
  onRetrySubtask,
  onSkipSubtask,
  onReassignSubtask,
  pause,
  onPauseTask,
  onResumeTask,
  t,
}: {
  detail: TaskDetail;
  diffs: DiffEntry[];
  onDecide: (decision: ReviewDecision, feedback?: string) => Promise<void>;
  onOpenDiff: (file: DiffEntry) => void;
  onOpenFile: (path: string, line?: number) => void;
  onRetrySubtask?: (subtaskId: string) => void;
  onSkipSubtask?: (subtaskId: string, reason?: string) => void;
  onReassignSubtask?: (subtaskId: string, agentId: string) => void;
  /** Pause info of this task (store `pauses[taskId]`). */
  pause?: PauseInfo;
  onPauseTask?: (taskId: string) => void;
  onResumeTask?: (taskId: string, budget?: TaskBudget) => void;
  t: TranslationDict;
}): React.ReactElement {
  const [feedback, setFeedback] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [showFeedbackInput, setShowFeedbackInput] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const { task, subtasks, reviews } = detail;

  const handleDecision = async (decision: ReviewDecision) => {
    if (decision === 'request_changes' && !showFeedbackInput) {
      setShowFeedbackInput(true);
      return;
    }

    setDeciding(true);
    setErr(null);
    try {
      await onDecide(decision, feedback.trim() || undefined);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : String(e));
      setDeciding(false);
    }
  };

  return (
    <div className="space-y-6 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-neutral-800">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-neutral-100">{t.resultTitle}</h2>
          <p className="text-xs text-neutral-400 [overflow-wrap:anywhere]">
            {task.title} (<span className="font-mono">{task.integrationBranch}</span>)
          </p>
        </div>
        <div className="flex items-center gap-3 min-w-0">
          {onPauseTask && onResumeTask && (
            <TaskControls
              taskId={task.id}
              state={task.state}
              pause={pause}
              createdAt={task.createdAt}
              onPause={onPauseTask}
              onResume={onResumeTask}
              t={t}
            />
          )}
          <Badge variant={task.state === 'awaiting_user_review' ? 'info' : 'default'}>
            {task.state}
          </Badge>
        </div>
      </div>

      {err && (
        <div className="p-3 text-xs bg-rose-950/60 border border-rose-800 text-rose-300 rounded">
          {err}
        </div>
      )}

      {/* Changed Files */}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-400">
          {t.changedFiles} ({diffs.length})
        </h3>
        {diffs.length === 0 ? (
          <p className="text-xs text-neutral-500 italic">No files changed</p>
        ) : (
          <div className="min-w-0 border border-neutral-800 rounded-lg overflow-hidden divide-y divide-neutral-800 bg-neutral-900 text-xs">
            {diffs.map((d) => (
              <div
                key={d.path}
                data-testid={TESTIDS.resultFileRow(d.path)}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-2.5 hover:bg-neutral-800/40"
              >
                <div className="flex min-w-0 items-center gap-2 font-mono">
                  <Badge variant={d.status === 'added' ? 'success' : d.status === 'deleted' ? 'error' : 'warning'}>
                    {d.status}
                  </Badge>
                  <span className="min-w-0 text-neutral-200 [overflow-wrap:anywhere]">{d.path}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="ghost" onClick={() => onOpenFile(d.path)}>
                    {t.openFile}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={TESTIDS.diffOpen(d.path)}
                    onClick={() => onOpenDiff(d)}
                  >
                    {t.viewDiff}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Subtasks and Reviews */}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-400">
          {t.subtasks} &amp; {t.reviews}
        </h3>
        <div className="grid grid-cols-1 gap-2">
          {subtasks.map((s) => {
            const rev = reviews.filter((r) => r.subtaskId === s.id).at(-1);
            return (
              <div
                key={s.id}
                data-testid={TESTIDS.subtaskRow(s.key)}
                className="min-w-0 p-3 bg-neutral-900 border border-neutral-800 rounded-lg space-y-1.5 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-blue-400">{s.key}</span>
                    <span className="min-w-0 font-medium text-neutral-200 [overflow-wrap:anywhere]">{s.title}</span>
                    <span data-testid={TESTIDS.subtaskState(s.key)}>
                      <Badge variant={s.state === 'failed' ? 'error' : s.state === 'merged' ? 'merged' : 'default'}>
                        {s.state}
                      </Badge>
                    </span>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <SubtaskActions
                      subtask={s}
                      onRetry={onRetrySubtask}
                      onSkip={onSkipSubtask}
                      onReassign={onReassignSubtask}
                      className="flex items-center gap-2"
                      t={t}
                    />
                    {rev && (
                      <Badge variant={rev.verdict === 'approve' ? 'success' : 'error'}>
                        review: {rev.verdict}
                      </Badge>
                    )}
                  </div>
                </div>
                {rev?.body.summary && (
                  <p className="min-w-0 text-neutral-400 text-xs pl-2 border-l border-neutral-800 [overflow-wrap:anywhere]">
                    {rev.body.summary}
                  </p>
                )}
                {rev?.body.issues && rev.body.issues.length > 0 && (
                  <div className="space-y-1 pt-1.5 border-t border-neutral-800/60">
                    {rev.body.issues.map((issue, idx) => (
                      <div
                        key={idx}
                        data-testid={TESTIDS.resultIssue(s.key, idx)}
                        onClick={() => issue.path && onOpenFile(issue.path, issue.line)}
                        className={`flex min-w-0 flex-wrap items-start justify-between gap-2 p-1.5 rounded bg-neutral-950 border border-neutral-800/80 ${
                          issue.path ? 'cursor-pointer hover:border-neutral-700' : ''
                        }`}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <Badge
                              variant={
                                issue.severity === 'blocker' || issue.severity === 'major'
                                  ? 'error'
                                  : 'warning'
                              }
                            >
                              {issue.severity}
                            </Badge>
                            <span className="min-w-0 text-neutral-300 [overflow-wrap:anywhere]">{issue.message}</span>
                          </div>
                          {issue.suggestion && (
                            <p className="min-w-0 text-neutral-400 font-mono text-xs [overflow-wrap:anywhere]">{issue.suggestion}</p>
                          )}
                        </div>
                        {issue.path && (
                          <span className="min-w-0 font-mono text-xs text-blue-400 [overflow-wrap:anywhere]">
                            {issue.path}
                            {issue.line ? `:${issue.line}` : ''}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Decision Actions */}
      <div className="p-4 bg-neutral-900 border border-neutral-800 rounded-lg space-y-4">
        {showFeedbackInput && (
          <div className="space-y-2">
            <label className="block text-xs font-medium text-neutral-200">
              {t.decisionRequestChanges} - Feedback:
            </label>
            <textarea
              rows={3}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder={t.feedbackPlaceholder}
              className="w-full px-3 py-2 bg-neutral-950 border border-neutral-800 rounded text-neutral-100 text-xs focus:outline-none focus:border-blue-500 font-mono"
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-neutral-800/80">
          <Button
            variant="danger"
            disabled={deciding}
            onClick={() => handleDecision('reject')}
          >
            {t.decisionReject}
          </Button>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              disabled={deciding}
              onClick={() => handleDecision('request_changes')}
            >
              {t.decisionRequestChanges}
            </Button>
            {/* Primary button is keep_branch per spec! */}
            <Button
              variant="primary"
              data-testid={TESTIDS.reviewKeepBranch}
              disabled={deciding}
              onClick={() => handleDecision('keep_branch')}
            >
              {deciding ? t.loading : t.decisionKeepBranch}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
