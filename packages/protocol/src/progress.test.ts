import { describe, expect, it } from 'vitest';
import { LAST_ACTIVITY_MAX_CHARS, lastActivityOf, stepOf, TASK_STATES } from './index.ts';
import type { AgentEvent, TaskState, TaskStep } from './index.ts';

describe('stepOf', () => {
  it('maps every state', () => {
    const expected: Record<TaskState, TaskStep> = {
      draft: 'plan',
      planning: 'plan',
      awaiting_plan_approval: 'approve',
      running: 'implement',
      integrating: 'integrate',
      awaiting_user_review: 'result',
      completed: 'result',
      paused: 'plan',
      cancelled: 'plan',
      failed: 'plan',
    };
    for (const state of TASK_STATES) expect(stepOf(state), state).toBe(expected[state]);
  });

  it('shows the step a paused or failed task came from', () => {
    expect(stepOf('paused', 'running')).toBe('implement');
    expect(stepOf('paused', 'integrating')).toBe('integrate');
    expect(stepOf('failed', undefined, 'awaiting_plan_approval')).toBe('approve');
    expect(stepOf('failed', 'running', 'integrating')).toBe('integrate');
  });
});

describe('lastActivityOf', () => {
  it('takes a tool call title with its first path', () => {
    const event: AgentEvent = { kind: 'tool_call', id: 't1', title: 'Edit', status: 'running', paths: ['a.ts', 'b.ts'] };
    expect(lastActivityOf(event, 5)).toEqual({ kind: 'tool_call', text: 'Edit a.ts', ts: 5 });
    expect(lastActivityOf({ kind: 'tool_call', id: 't2', title: 'Run tests', status: 'pending' }, 6)).toEqual({
      kind: 'tool_call',
      text: 'Run tests',
      ts: 6,
    });
  });

  it('takes the first non-empty line of an answer', () => {
    expect(lastActivityOf({ kind: 'message', channel: 'answer', text: '\n\n  Done.\nMore' }, 1)).toEqual({
      kind: 'message',
      text: 'Done.',
      ts: 1,
    });
    expect(lastActivityOf({ kind: 'message', channel: 'answer', text: ' \n ' }, 1)).toBeUndefined();
  });

  it('skips thoughts and every other kind', () => {
    expect(lastActivityOf({ kind: 'message', channel: 'thought', text: 'hmm' }, 1)).toBeUndefined();
    expect(lastActivityOf({ kind: 'usage', inputTokens: 1 }, 1)).toBeUndefined();
    expect(lastActivityOf({ kind: 'plan', entries: [] }, 1)).toBeUndefined();
  });

  it('cuts long text to 160 characters ending with an ellipsis', () => {
    const text = 'x'.repeat(500);
    const got = lastActivityOf({ kind: 'message', channel: 'answer', text }, 1)!;
    expect(Array.from(got.text)).toHaveLength(LAST_ACTIVITY_MAX_CHARS);
    expect(got.text.endsWith('…')).toBe(true);
    const exact = 'y'.repeat(160);
    expect(lastActivityOf({ kind: 'message', channel: 'answer', text: exact }, 1)!.text).toBe(exact);
  });
});
