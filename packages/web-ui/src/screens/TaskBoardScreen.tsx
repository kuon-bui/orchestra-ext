import React, { useState } from 'react';
import type { RunBrief, SubtaskRecord, TaskBudget, TaskRecord, TaskState } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import type { BadgeVariant } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { Modal } from '../components/Modal.tsx';
import { StepBar } from '../components/StepBar.tsx';
import { PAUSABLE_STATES, TaskControls } from '../components/TaskControls.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { PauseInfo } from '../store/types.ts';

function stateBadgeVariant(state: TaskState): BadgeVariant {
  switch (state) {
    case 'running':
    case 'planning':
    case 'integrating':
      return 'running';
    case 'completed':
      return 'success';
    case 'awaiting_user_review':
    case 'awaiting_plan_approval':
      return 'info';
    case 'failed':
      return 'error';
    case 'paused':
      return 'warning';
    default:
      return 'default';
  }
}

/** A failed task's reason in plain words; a reason without a known shape is shown as the core wrote it. */
export function failReasonText(reason: string, t: TranslationDict): string {
  const fill = (template: string, detail: string) => template.replace('{detail}', () => detail);
  if (reason === 'main_repo_modified' || reason.startsWith('main_repo_modified:')) return t.failMainRepoModified;
  const planning = /^planning failed[^:]*:\s*([\s\S]*)$/.exec(reason);
  if (planning) return fill(t.failPlanning, planning[1]!);
  const orchestrator = /^orchestrator_error:\s*([\s\S]*)$/.exec(reason);
  if (orchestrator) return fill(t.failOrchestrator, orchestrator[1]!);
  return reason;
}

/** What an agent is doing right now, in words: a running review or plan has no tool call worth showing. */
function runLabel(run: RunBrief | undefined, t: TranslationDict): string | undefined {
  if (!run || run.state !== 'running') return undefined;
  const key =
    run.kind === 'review'
      ? 'agentReviewing'
      : run.kind === 'plan'
        ? 'agentPlanning'
        : run.kind === 'integrate_fix'
          ? 'agentIntegrating'
          : undefined;
  return key ? t[key].replace('{agent}', () => run.agentId) : undefined;
}

type SubtaskLine = {
  id: string;
  key: string;
  title?: string;
  state: string;
  record?: SubtaskRecord;
  last?: string;
};

/**
 * One line per subtask. A card whose task has a progress summary follows it (and keeps the subtasks the board loaded
 * that it does not list yet); one without (an older core) shows only the loaded subtasks, without activity.
 */
function subtaskLines(task: TaskRecord, loaded: SubtaskRecord[], t: TranslationDict): SubtaskLine[] {
  if (!task.progress) return loaded.map((r) => ({ id: r.id, key: r.key, title: r.title, state: r.state, record: r }));
  const lines: SubtaskLine[] = task.progress.subtasks.map((p) => {
    const record = loaded.find((r) => r.id === p.subtaskId);
    const last = (p.run?.kind === 'review' ? runLabel(p.run, t) : undefined) ?? p.last?.text;
    return {
      id: p.subtaskId,
      key: p.key,
      ...(record ? { title: record.title, record } : {}),
      state: record?.state ?? p.state,
      ...(last ? { last } : {}),
    };
  });
  const known = new Set(lines.map((l) => l.id));
  for (const r of loaded) {
    if (!known.has(r.id)) lines.push({ id: r.id, key: r.key, title: r.title, state: r.state, record: r });
  }
  return lines;
}

/** The task-level line while planning or integrating: who is working, and the last thing they did. */
function taskLine(task: TaskRecord, t: TranslationDict): string | undefined {
  const progress = task.progress;
  if (!progress || (task.state !== 'planning' && task.state !== 'integrating')) return undefined;
  const parts = [runLabel(progress.taskRun, t), progress.taskLast?.text].filter((x): x is string => !!x);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function TaskBoardScreen({
  tasks,
  activeTaskId,
  subtasks = [],
  onSelectTask,
  onNewTask,
  onContinueTask,
  onRetrySubtask,
  onSkipSubtask,
  onReassignSubtask,
  pauses = {},
  onPauseTask,
  onResumeTask,
  t,
}: {
  tasks: TaskRecord[];
  activeTaskId?: string | null;
  subtasks?: SubtaskRecord[];
  /** The card was clicked (outside its buttons): opens the task. */
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
  /** Continue on a failed card; the card shows the button only when the core says where the task failed from. */
  onContinueTask?: (taskId: string) => void;
  onRetrySubtask?: (subtaskId: string) => void;
  onSkipSubtask?: (subtaskId: string, reason?: string) => void;
  onReassignSubtask?: (subtaskId: string, agentId: string) => void;
  /** Pause info by task id (store `pauses`). */
  pauses?: Record<string, PauseInfo>;
  onPauseTask?: (taskId: string) => void;
  onResumeTask?: (taskId: string, budget?: TaskBudget) => void;
  t: TranslationDict;
}): React.ReactElement {
  const [skipConfirmSubtask, setSkipConfirmSubtask] = useState<SubtaskRecord | null>(null);
  const [reassignSubtask, setReassignSubtask] = useState<SubtaskRecord | null>(null);
  const [reassignAgent, setReassignAgent] = useState('');

  return (
    <div className="flex flex-col h-full space-y-4">
      <div className="flex items-center justify-between pb-2 border-b border-neutral-800">
        <div>
          <h2 className="text-lg font-semibold text-neutral-100">{t.board}</h2>
          <p className="text-xs text-neutral-400">
            {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
          </p>
        </div>
        <Button variant="primary" data-testid={TESTIDS.newTaskButton} onClick={onNewTask}>
          + {t.createTaskBtn}
        </Button>
      </div>

      {tasks.length === 0 ? (
        <div className="flex flex-col items-center justify-center p-12 text-center border border-dashed border-neutral-800 rounded-lg">
          <p className="text-sm text-neutral-400 mb-4">{t.noTasks}</p>
          <Button variant="primary" data-testid={TESTIDS.newTaskButton} onClick={onNewTask}>
            + {t.createTaskBtn}
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {tasks.map((task) => {
            const isSelected = task.id === activeTaskId;
            const lines = subtaskLines(
              task,
              subtasks.filter((s) => s.taskId === task.id),
              t,
            );
            const taskActivity = taskLine(task, t);
            return (
              <div
                key={task.id}
                data-testid={TESTIDS.taskCard(task.id)}
                onClick={() => onSelectTask(task.id)}
                className={`min-w-0 p-4 rounded-lg border transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-neutral-800/90 border-blue-500 ring-1 ring-blue-500'
                    : 'bg-neutral-900 border-neutral-800 hover:border-neutral-700'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    {/* A long id wraps instead of widening the card past a narrow sidebar. */}
                    <div data-testid={TESTIDS.taskIdRow} className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="font-mono text-xs text-neutral-400 break-all">{task.id}</span>
                      <span data-testid={TESTIDS.taskState}>
                        <Badge variant={stateBadgeVariant(task.state)}>{task.state}</Badge>
                      </span>
                      <Badge variant="default">{task.mode}</Badge>
                    </div>
                    <h3 className="text-sm font-medium text-neutral-100 break-words">{task.title}</h3>
                  </div>
                  <div className="text-right text-xs text-neutral-400 shrink-0">
                    {new Date(task.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </div>
                </div>
                {task.description && (
                  <p className="mt-2 text-xs text-neutral-400 line-clamp-2">{task.description}</p>
                )}
                {task.progress && (
                  <div className="mt-3">
                    <StepBar taskId={task.id} step={task.progress.step} state={task.state} t={t} />
                  </div>
                )}
                {taskActivity && (
                  <p
                    data-testid={TESTIDS.taskLast(task.id)}
                    className="mt-2 font-mono text-xs text-neutral-400 [overflow-wrap:anywhere]"
                  >
                    {taskActivity}
                  </p>
                )}
                {task.state === 'failed' && (task.failedReason || task.failedFrom) && (
                  <div className="mt-2 space-y-2" onClick={(e) => e.stopPropagation()}>
                    {task.failedReason && (
                      <p data-testid={TESTIDS.taskFailedReason(task.id)} className="text-xs text-rose-300 [overflow-wrap:anywhere]">
                        {failReasonText(task.failedReason, t)}
                      </p>
                    )}
                    {task.failedFrom && onContinueTask && (
                      <Button
                        size="sm"
                        variant="primary"
                        data-testid={TESTIDS.taskContinue(task.id)}
                        onClick={() => onContinueTask(task.id)}
                      >
                        {t.continueTask}
                      </Button>
                    )}
                  </div>
                )}
                {onPauseTask && onResumeTask && (PAUSABLE_STATES.includes(task.state) || task.state === 'paused') && (
                  <div className="mt-2 w-full">
                    <TaskControls
                      taskId={task.id}
                      state={task.state}
                      pause={pauses[task.id]}
                      createdAt={task.createdAt}
                      onPause={onPauseTask}
                      onResume={onResumeTask}
                      t={t}
                    />
                  </div>
                )}
                <div className="mt-3 flex items-center gap-4 text-xs text-neutral-400 pt-2 border-t border-neutral-800/60">
                  <span>{t.branch}: <span className="font-mono text-neutral-300">{task.integrationBranch ?? 'none'}</span></span>
                </div>

                {lines.length > 0 && (
                  <div className="mt-3 space-y-2 pt-2 border-t border-neutral-800/60">
                    {lines.map((l) => {
                      const s = l.record;
                      const canAct = s !== undefined && (s.state === 'failed' || s.state === 'blocked');
                      return (
                        <div
                          key={l.id}
                          data-testid={TESTIDS.subtaskRow(l.key)}
                          className="min-w-0 p-2 rounded bg-neutral-950/60 border border-neutral-800/60 text-xs"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                            <span className="font-mono font-bold text-blue-400">{l.key}</span>
                            {l.title && <span className="text-neutral-200 [overflow-wrap:anywhere] min-w-0">{l.title}</span>}
                            <span data-testid={TESTIDS.subtaskState(l.key)}>
                              <Badge variant={l.state === 'failed' ? 'error' : l.state === 'merged' ? 'merged' : 'default'}>
                                {l.state}
                              </Badge>
                            </span>
                          </div>
                          {l.last && (
                            <p
                              data-testid={TESTIDS.subtaskLast(l.key)}
                              className="mt-1 font-mono text-neutral-400 [overflow-wrap:anywhere]"
                            >
                              {l.last}
                            </p>
                          )}
                          {s && canAct && (
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                              {onRetrySubtask && (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  data-testid={TESTIDS.subtaskRetry(l.key)}
                                  onClick={() => onRetrySubtask(s.id)}
                                >
                                  {t.retry}
                                </Button>
                              )}
                              {onSkipSubtask && (
                                <Button
                                  size="sm"
                                  variant="danger"
                                  data-testid={TESTIDS.subtaskSkip(l.key)}
                                  onClick={() => setSkipConfirmSubtask(s)}
                                >
                                  {t.skip}
                                </Button>
                              )}
                              {onReassignSubtask && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  data-testid={TESTIDS.subtaskReassign(l.key)}
                                  onClick={() => {
                                    setReassignSubtask(s);
                                    setReassignAgent(s.assignedAgent ?? '');
                                  }}
                                >
                                  {t.reassign}
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Skip confirmation modal */}
      <Modal
        title={t.skipConfirmTitle}
        isOpen={skipConfirmSubtask !== null}
        onClose={() => setSkipConfirmSubtask(null)}
      >
        <div className="space-y-4 text-xs">
          <p className="text-neutral-300">{t.skipConfirmMessage}</p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-800">
            <Button variant="ghost" onClick={() => setSkipConfirmSubtask(null)}>
              {t.cancel}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (skipConfirmSubtask && onSkipSubtask) {
                  onSkipSubtask(skipConfirmSubtask.id);
                  setSkipConfirmSubtask(null);
                }
              }}
            >
              {t.skip}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Reassign modal */}
      <Modal
        title={t.reassign}
        isOpen={reassignSubtask !== null}
        onClose={() => setReassignSubtask(null)}
      >
        <div className="space-y-4 text-xs">
          <div className="space-y-1.5">
            <label className="block text-neutral-300 font-medium">{t.reassignTo}:</label>
            <input
              type="text"
              value={reassignAgent}
              onChange={(e) => setReassignAgent(e.target.value)}
              placeholder="agent-id"
              className="w-full px-3 py-1.5 bg-neutral-900 border border-neutral-800 rounded text-neutral-100"
            />
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-800">
            <Button variant="ghost" onClick={() => setReassignSubtask(null)}>
              {t.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={!reassignAgent.trim()}
              onClick={() => {
                if (reassignSubtask && onReassignSubtask && reassignAgent.trim()) {
                  onReassignSubtask(reassignSubtask.id, reassignAgent.trim());
                  setReassignSubtask(null);
                }
              }}
            >
              {t.reassign}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
