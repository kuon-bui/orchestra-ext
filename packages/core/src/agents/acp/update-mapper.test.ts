import { describe, expect, it } from 'vitest';
import { mapStopReason, UpdateMapper } from './update-mapper.ts';

const text = (t: string) => ({ type: 'text', text: t });

describe('UpdateMapper', () => {
  it('maps message chunks and accumulates only answer text into finalText', () => {
    const m = new UpdateMapper();
    m.startTurn();
    expect(m.map({ sessionUpdate: 'agent_thought_chunk', content: text('hmm') })).toEqual([
      { kind: 'message', channel: 'thought', text: 'hmm' },
    ]);
    expect(m.map({ sessionUpdate: 'agent_message_chunk', content: text('Hel') })).toEqual([
      { kind: 'message', channel: 'answer', text: 'Hel' },
    ]);
    m.map({ sessionUpdate: 'agent_message_chunk', content: text('lo') });
    expect(m.finalText).toBe('Hello');
    expect(m.map({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'x' } })).toEqual(
      [],
    );
    m.startTurn();
    expect(m.finalText).toBe('');
  });

  it('separates answer messages split by a new message id or by tool work', () => {
    const m = new UpdateMapper();
    m.startTurn();
    m.map({ sessionUpdate: 'agent_message_chunk', content: text('First.'), messageId: 'm1' });
    m.map({ sessionUpdate: 'agent_message_chunk', content: text('Second.'), messageId: 'm2' });
    m.map({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'x' });
    m.map({ sessionUpdate: 'agent_message_chunk', content: text('Third.') });
    expect(m.finalText).toBe('First.\n\nSecond.\n\nThird.');
  });

  it('tracks tool calls across updates, with paths from locations and file_edit from diffs', () => {
    const m = new UpdateMapper();
    expect(
      m.map({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Edit a.ts',
        status: 'pending',
        locations: [{ path: '/w/a.ts', line: 3 }],
      }),
    ).toEqual([{ kind: 'tool_call', id: 't1', title: 'Edit a.ts', status: 'pending', paths: ['/w/a.ts'] }]);
    expect(m.map({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' })).toEqual([
      { kind: 'tool_call', id: 't1', title: 'Edit a.ts', status: 'running', paths: ['/w/a.ts'] },
    ]);
    expect(
      m.map({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        content: [
          { type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' },
          { type: 'content', content: text('ok') },
        ],
      }),
    ).toEqual([
      { kind: 'tool_call', id: 't1', title: 'Edit a.ts', status: 'done', paths: ['/w/a.ts'] },
      { kind: 'file_edit', path: '/w/a.ts' },
    ]);
    expect(m.map({ sessionUpdate: 'tool_call_update', toolCallId: 'unknown', status: 'failed' })).toEqual([
      { kind: 'tool_call', id: 'unknown', title: '', status: 'failed' },
    ]);
  });

  it('maps plans', () => {
    expect(
      new UpdateMapper().map({
        sessionUpdate: 'plan',
        entries: [{ content: 'step 1', priority: 'high', status: 'in_progress' }],
      }),
    ).toEqual([{ kind: 'plan', entries: [{ content: 'step 1', status: 'in_progress' }] }]);
  });

  it('maps usage: USD cost only, tokens only from _meta, never used/size', () => {
    const m = new UpdateMapper();
    expect(
      m.map({
        sessionUpdate: 'usage_update',
        used: 1500,
        size: 200000,
        cost: { amount: 0.5, currency: 'USD' },
      }),
    ).toEqual([{ kind: 'usage', costUsd: 0.5 }]);
    expect(
      m.map({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 0.5, currency: 'EUR' } }),
    ).toEqual([]);
    expect(
      m.map({
        sessionUpdate: 'usage_update',
        used: 1,
        size: 2,
        _meta: { inputTokens: 10, outputTokens: 'x' },
      }),
    ).toEqual([{ kind: 'usage', inputTokens: 10 }]);
  });

  it('returns null for kinds without a mapping and tolerates malformed input', () => {
    const m = new UpdateMapper();
    expect(m.map({ sessionUpdate: 'current_mode_update', currentModeId: 'x' })).toBeNull();
    expect(m.map({ sessionUpdate: 'user_message_chunk', content: text('x') })).toBeNull();
    expect(m.map('nope')).toBeNull();
    expect(m.map({ sessionUpdate: 'tool_call' })).toEqual([]);
    expect(m.map({ sessionUpdate: 'plan', entries: 'x' })).toEqual([]);
  });
});

describe('mapStopReason', () => {
  it.each([
    ['end_turn', 'end_turn'],
    ['cancelled', 'cancelled'],
    ['max_tokens', 'max_tokens'],
    ['max_turn_requests', 'max_tokens'],
    ['refusal', 'refusal'],
    ['something_new', 'error'],
    [undefined, 'error'],
  ])('%s → %s', (input, expected) => {
    expect(mapStopReason(input)).toBe(expected);
  });
});
