import React from 'react';
import type { TaskRecord, TaskState } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import type { BadgeVariant } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import type { TranslationDict } from '../store/i18n.ts';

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
  onSelectTask,
  onNewTask,
  t,
}: {
  tasks: TaskRecord[];
  activeTaskId?: string | null;
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
  t: TranslationDict;
}): React.ReactElement {
  return (
    <div className="flex flex-col h-full space-y-4">
      <div className="flex items-center justify-between pb-2 border-b border-neutral-800">
        <div>
          <h2 className="text-lg font-semibold text-neutral-100">{t.board}</h2>
          <p className="text-xs text-neutral-400">
            {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
          </p>
        </div>
        <Button variant="primary" onClick={onNewTask}>
          + {t.createTaskBtn}
        </Button>
      </div>

      {tasks.length === 0 ? (
        <div className="flex flex-col items-center justify-center p-12 text-center border border-dashed border-neutral-800 rounded-lg">
          <p className="text-sm text-neutral-400 mb-4">{t.noTasks}</p>
          <Button variant="primary" onClick={onNewTask}>
            + {t.createTaskBtn}
          </Button>
        </div>
      ) : (
        <div className="grid gap-3">
          {tasks.map((task) => {
            const isSelected = task.id === activeTaskId;
            return (
              <div
                key={task.id}
                onClick={() => onSelectTask(task.id)}
                className={`p-4 rounded-lg border transition-all cursor-pointer ${
                  isSelected
                    ? 'bg-neutral-800/90 border-blue-500 ring-1 ring-blue-500'
                    : 'bg-neutral-900 border-neutral-800 hover:border-neutral-700'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-neutral-400">{task.id}</span>
                      <Badge variant={stateBadgeVariant(task.state)}>{task.state}</Badge>
                      <Badge variant="default">{task.mode}</Badge>
                    </div>
                    <h3 className="text-sm font-medium text-neutral-100">{task.title}</h3>
                  </div>
                  <div className="text-right text-xs text-neutral-400">
                    {new Date(task.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </div>
                </div>
                {task.description && (
                  <p className="mt-2 text-xs text-neutral-400 line-clamp-2">{task.description}</p>
                )}
                <div className="mt-3 flex items-center gap-4 text-xs text-neutral-400 pt-2 border-t border-neutral-800/60">
                  <span>{t.branch}: <span className="font-mono text-neutral-300">{task.integrationBranch ?? 'none'}</span></span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
