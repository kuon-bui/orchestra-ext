import { SUBTASK_STATES, TASK_STATES } from '@orchestra/protocol';
import type { SubtaskState, TaskState } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import {
  SUBTASK_TRANSITIONS,
  TASK_TRANSITIONS,
  TERMINAL_SUBTASK_STATES,
  TERMINAL_TASK_STATES,
  canTransitionSubtask,
  canTransitionTask,
} from './state-machine.ts';

const NON_TERMINAL_TASK = TASK_STATES.filter((s) => !TERMINAL_TASK_STATES.includes(s));
const NON_TERMINAL_SUBTASK = SUBTASK_STATES.filter((s) => !TERMINAL_SUBTASK_STATES.includes(s));

// Spec §7 written out independently of the implementation's tables.
const ALLOWED_TASK: [TaskState, TaskState][] = [
  ['draft', 'planning'],
  ['planning', 'awaiting_plan_approval'],
  ['awaiting_plan_approval', 'running'],
  ['running', 'integrating'],
  ['integrating', 'awaiting_user_review'],
  ['integrating', 'running'],
  ['awaiting_user_review', 'completed'],
  ['awaiting_user_review', 'running'],
  ...NON_TERMINAL_TASK.flatMap((s): [TaskState, TaskState][] => [
    [s, 'cancelled'],
    [s, 'failed'],
    ...(s === 'paused' ? [] : ([[s, 'paused']] as [TaskState, TaskState][])),
  ]),
  // Resume: back to whichever state it was paused from.
  ...NON_TERMINAL_TASK.filter((s) => s !== 'paused').map((s): [TaskState, TaskState] => ['paused', s]),
  // Continue (P4): back to whichever state it failed from; only `task.continue` takes this way out.
  ...NON_TERMINAL_TASK.filter((s) => s !== 'paused').map((s): [TaskState, TaskState] => ['failed', s]),
];

const ALLOWED_SUBTASK: [SubtaskState, SubtaskState][] = [
  ['pending', 'ready'],
  ['ready', 'in_progress'],
  ['ready', 'blocked'],
  ['in_progress', 'in_review'],
  ['in_progress', 'ready'],
  ['in_progress', 'blocked'],
  ['in_review', 'approved'],
  ['in_review', 'changes_requested'],
  ['in_review', 'blocked'],
  ['changes_requested', 'in_progress'],
  ['approved', 'merged'],
  ['approved', 'in_progress'],
  ['approved', 'blocked'],
  ['blocked', 'ready'],
  ['failed', 'ready'],
  ['failed', 'skipped'],
  ...NON_TERMINAL_SUBTASK.flatMap((s): [SubtaskState, SubtaskState][] => [
    [s, 'skipped'],
    [s, 'cancelled'],
    [s, 'failed'],
  ]),
];

describe('task transitions', () => {
  const allowed = new Set(ALLOWED_TASK.map(([a, b]) => `${a}>${b}`));

  it('allows exactly the pairs of spec 7, checked for every pair of states', () => {
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        expect(canTransitionTask(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it('has no way out of completed/cancelled, keeps failed terminal, and no self transitions', () => {
    expect(TERMINAL_TASK_STATES).toEqual(['completed', 'cancelled', 'failed']);
    for (const s of ['completed', 'cancelled'] as const) expect(TASK_TRANSITIONS[s]).toEqual([]);
    expect(TASK_TRANSITIONS.failed).toEqual([
      'draft',
      'planning',
      'awaiting_plan_approval',
      'running',
      'integrating',
      'awaiting_user_review',
    ]);
    for (const s of TASK_STATES) expect(TASK_TRANSITIONS[s]).not.toContain(s);
  });

  it('rejects representative skips', () => {
    expect(canTransitionTask('draft', 'running')).toBe(false);
    expect(canTransitionTask('planning', 'running')).toBe(false);
    expect(canTransitionTask('running', 'completed')).toBe(false);
    expect(canTransitionTask('completed', 'running')).toBe(false);
    expect(canTransitionTask('paused', 'paused')).toBe(false);
  });
});

describe('subtask transitions', () => {
  const allowed = new Set(ALLOWED_SUBTASK.map(([a, b]) => `${a}>${b}`));

  it('allows exactly the pairs of spec 7, checked for every pair of states', () => {
    for (const from of SUBTASK_STATES) {
      for (const to of SUBTASK_STATES) {
        expect(canTransitionSubtask(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it('has no way out of merged/skipped/cancelled, allows retry and skip from failed, and no self transitions', () => {
    for (const s of ['merged', 'skipped', 'cancelled'] as const) expect(SUBTASK_TRANSITIONS[s]).toEqual([]);
    expect(SUBTASK_TRANSITIONS.failed).toEqual(['ready', 'skipped']);
    for (const s of SUBTASK_STATES) expect(SUBTASK_TRANSITIONS[s]).not.toContain(s);
  });

  it('rejects representative skips', () => {
    expect(canTransitionSubtask('pending', 'in_progress')).toBe(false);
    expect(canTransitionSubtask('ready', 'merged')).toBe(false);
    expect(canTransitionSubtask('in_review', 'merged')).toBe(false);
    expect(canTransitionSubtask('merged', 'ready')).toBe(false);
  });
});
