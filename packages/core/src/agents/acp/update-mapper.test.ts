import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mapStopReason, UpdateMapper } from './update-mapper.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

  it('config_option_update with a new model currentValue → model_changed; same value → null; non-model option → null', () => {
    const m = new UpdateMapper();
    expect(
      m.map({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'theme', category: 'theme', currentValue: 'dark' }],
      }),
    ).toBeNull();

    expect(
      m.map({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'cx/gpt-6-luna' }],
      }),
    ).toEqual([{ kind: 'model_changed', model: 'cx/gpt-6-luna' }]);

    expect(
      m.map({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'cx/gpt-6-luna' }],
      }),
    ).toBeNull();

    expect(
      m.map({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'ds/deepseek-v4-flash' }],
      }),
    ).toEqual([{ kind: 'model_changed', model: 'ds/deepseek-v4-flash' }]);
  });

  it('usage_update carrying _meta["_claude/model"] different from the session model → only a usage event, never model_changed', () => {
    const m = new UpdateMapper();
    m.setKnownModel('cx/gpt-6-luna');
    const events = m.map({
      sessionUpdate: 'usage_update',
      used: 100,
      size: 1000,
      cost: { amount: 0.1, currency: 'USD' },
      _meta: { '_claude/model': 'haiku', inputTokens: 50, outputTokens: 25 },
    });
    expect(events).toEqual([{ kind: 'usage', costUsd: 0.1, inputTokens: 50, outputTokens: 25 }]);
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

describe('real transcript fixtures', () => {
  const readFixture = (relPath: string) => {
    const fullPath = path.resolve(__dirname, '../../../../../e2e/fixtures/transcripts', relPath);
    return readFileSync(fullPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };

  it('maps codex implement transcript into complete tool, diff, usage, and message events', () => {
    const lines = readFixture('codex/implement.jsonl');
    const mapper = new UpdateMapper();
    mapper.startTurn();

    const allEvents = lines.flatMap((line) => mapper.map(line) ?? []);
    expect(allEvents).toEqual([
      {
        kind: 'tool_call',
        id: 'call_1',
        title: 'terminal/run node test',
        status: 'pending',
        paths: ['test/calc.test.ts'],
      },
      {
        kind: 'tool_call',
        id: 'call_1',
        title: 'terminal/run node test',
        status: 'running',
        paths: ['test/calc.test.ts'],
      },
      {
        kind: 'tool_call',
        id: 'call_1',
        title: 'terminal/run node test',
        status: 'done',
        paths: ['test/calc.test.ts'],
      },
      {
        kind: 'file_edit',
        path: 'src/calc.ts',
      },
      {
        kind: 'usage',
        costUsd: 0.042,
        inputTokens: 850,
        outputTokens: 250,
      },
      {
        kind: 'message',
        channel: 'answer',
        text: 'Implemented add function with tests passing.',
      },
    ]);
    expect(mapper.finalText).toBe('Implemented add function with tests passing.');
  });

  it('maps claude plan transcript into thought, plan, usage, and message events', () => {
    const lines = readFixture('claude/plan.jsonl');
    const mapper = new UpdateMapper();
    mapper.startTurn();

    const allEvents = lines.flatMap((line) => mapper.map(line) ?? []);
    expect(allEvents).toEqual([
      {
        kind: 'message',
        channel: 'thought',
        text: 'Analyzing requirements for authentication module...',
      },
      {
        kind: 'plan',
        entries: [
          { content: 'S1: Create User model', status: 'in_progress' },
          { content: 'S2: Implement JWT token generator', status: 'pending' },
        ],
      },
      {
        kind: 'message',
        channel: 'answer',
        text: 'Plan ready with 2 subtasks:\n- S1: Create User model\n- S2: Implement JWT token generator',
      },
      {
        kind: 'usage',
        costUsd: 0.15,
        inputTokens: 1500,
        outputTokens: 500,
      },
    ]);
    expect(mapper.finalText).toContain('Plan ready with 2 subtasks:');
  });

  it('maps claude review transcript into thought, tool_call, message, and usage events', () => {
    const lines = readFixture('claude/review.jsonl');
    const mapper = new UpdateMapper();
    mapper.startTurn();

    const allEvents = lines.flatMap((line) => mapper.map(line) ?? []);
    expect(allEvents).toEqual([
      {
        kind: 'message',
        channel: 'thought',
        text: 'Reviewing implementation for S1...',
      },
      {
        kind: 'tool_call',
        id: 'call_rev_1',
        title: 'read_file src/calc.ts',
        status: 'pending',
        paths: ['src/calc.ts'],
      },
      {
        kind: 'tool_call',
        id: 'call_rev_1',
        title: 'read_file src/calc.ts',
        status: 'done',
        paths: ['src/calc.ts'],
      },
      {
        kind: 'message',
        channel: 'answer',
        text: 'Code looks clean, type safe, and well tested. Approved.',
      },
      {
        kind: 'usage',
        costUsd: 0.05,
        inputTokens: 600,
        outputTokens: 200,
      },
    ]);
    expect(mapper.finalText).toBe('Code looks clean, type safe, and well tested. Approved.');
  });
});
