import React, { useState } from 'react';
import type { SubtaskRecord, TaskBudget, TaskRecord, TaskState } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import type { BadgeVariant } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { Modal } from '../components/Modal.tsx';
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

export function TaskBoardScreen({
  tasks,
  activeTaskId,
  subtasks = [],
  onSelectTask,
  onNewTask,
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
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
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
        <div className="grid gap-3">
          {tasks.map((task) => {
            const isSelected = task.id === activeTaskId;
            const taskSubtasks = subtasks.filter((s) => s.taskId === task.id);
            return (
              <div
                key={task.id}
                data-testid={TESTIDS.taskCard(task.id)}
                onClick={() => onSelectTask(task.id)}
                className={`p-4 rounded-lg border transition-all cursor-pointer ${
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

                {taskSubtasks.length > 0 && (
                  <div className="mt-3 space-y-2 pt-2 border-t border-neutral-800/60">
                    {taskSubtasks.map((s) => {
                      const canAct = s.state === 'failed' || s.state === 'blocked';
                      return (
                        <div
                          key={s.id}
                          data-testid={TESTIDS.subtaskRow(s.key)}
                          className="flex items-center justify-between p-2 rounded bg-neutral-950/60 border border-neutral-800/60 text-xs"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-blue-400">{s.key}</span>
                            <span className="text-neutral-200">{s.title}</span>
                            <span data-testid={TESTIDS.subtaskState(s.key)}>
                              <Badge variant={s.state === 'failed' ? 'error' : s.state === 'merged' ? 'merged' : 'default'}>
                                {s.state}
                              </Badge>
                            </span>
                          </div>
                          {canAct && (
                            <div className="flex items-center gap-2">
                              {onRetrySubtask && (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  data-testid={TESTIDS.subtaskRetry(s.key)}
                                  onClick={() => onRetrySubtask(s.id)}
                                >
                                  {t.retry}
                                </Button>
                              )}
                              {onSkipSubtask && (
                                <Button
                                  size="sm"
                                  variant="danger"
                                  data-testid={TESTIDS.subtaskSkip(s.key)}
                                  onClick={() => setSkipConfirmSubtask(s)}
                                >
                                  {t.skip}
                                </Button>
                              )}
                              {onReassignSubtask && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  data-testid={TESTIDS.subtaskReassign(s.key)}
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
