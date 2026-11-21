import type { SubtaskState, TaskState } from '@orchestra/protocol';

// Spec §7. Pausing is task-level only (docs/decisions.md): subtasks have no `paused` state.

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['completed', 'cancelled', 'failed'];
export const TERMINAL_SUBTASK_STATES: readonly SubtaskState[] = ['merged', 'skipped', 'cancelled', 'failed'];

/*
 * Subtask reasons the engine writes and `TaskService` reads back to revive subtasks when a failed task is
 * continued (P4 spec §5.3): defined once, so that rewording one side cannot silently stop the revival.
 */
/** The run of the subtask (or a review of it) found the main repo changed since the task's baseline. */
export const MAIN_REPO_MODIFIED = 'main_repo_modified';
/** The subtask's implementation reported after its task had already ended. */
export const TASK_ENDED_REASON = 'task ended';
/** The subtask's run was interrupted because its task went to `state`. */
export const interruptedReason = (state: TaskState): string => `task ${state}`;

const ABORT_TASK: TaskState[] = ['paused', 'cancelled', 'failed'];
const ABORT_SUBTASK: SubtaskState[] = ['skipped', 'cancelled', 'failed'];

/**
 * `paused` lists every state a task can be paused from; which one a resume may go back to is the
 * `paused_from` of the individual task (TaskService enforces it), not something this table knows.
 */
export const TASK_TRANSITIONS: Record<TaskState, TaskState[]> = {
  draft: ['planning', ...ABORT_TASK],
  planning: ['awaiting_plan_approval', ...ABORT_TASK],
  awaiting_plan_approval: ['running', ...ABORT_TASK],
  running: ['integrating', ...ABORT_TASK],
  integrating: ['awaiting_user_review', 'running', ...ABORT_TASK],
  awaiting_user_review: ['completed', 'running', ...ABORT_TASK],
  paused: [
    'draft',
    'planning',
    'awaiting_plan_approval',
    'running',
    'integrating',
    'awaiting_user_review',
    'cancelled',
    'failed',
  ],
  completed: [],
  cancelled: [],
  /**
   * Continue (P4 spec §5.3): `failed` stays in TERMINAL_TASK_STATES (recovery, purge and CLI `run` treat it
   * as final); only `TaskService.continueTask` leaves it, and only into the task's own `failed_from`.
   */
  failed: ['draft', 'planning', 'awaiting_plan_approval', 'running', 'integrating', 'awaiting_user_review'],
};

export const SUBTASK_TRANSITIONS: Record<SubtaskState, SubtaskState[]> = {
  pending: ['ready', ...ABORT_SUBTASK],
  // `blocked` here is "no healthy agent left" (spec §13, reason `no_agent`).
  ready: ['in_progress', 'blocked', ...ABORT_SUBTASK],
  // `blocked`: the agent could not start and no other healthy implementer is left (spec §13).
  in_progress: ['in_review', 'ready', 'blocked', ...ABORT_SUBTASK],
  in_review: ['approved', 'changes_requested', 'blocked', ...ABORT_SUBTASK],
  changes_requested: ['in_progress', ...ABORT_SUBTASK],
  // `blocked`: merge conflicts the implementer's fix runs did not resolve (reason `merge_conflict`).
  approved: ['merged', 'in_progress', 'blocked', ...ABORT_SUBTASK],
  blocked: ['ready', ...ABORT_SUBTASK],
  merged: [],
  skipped: [],
  cancelled: [],
  // User retry (`subtask.retry`): blocked|failed -> ready (spec §13); or user skip (`subtask.skip`)
  failed: ['ready', 'skipped'],
};

export const canTransitionTask = (from: TaskState, to: TaskState): boolean =>
  TASK_TRANSITIONS[from].includes(to);
export const canTransitionSubtask = (from: SubtaskState, to: SubtaskState): boolean =>
  SUBTASK_TRANSITIONS[from].includes(to);
