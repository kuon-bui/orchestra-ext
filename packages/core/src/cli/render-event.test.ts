import type { CoreEvent } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { renderCoreEvent, singleLine } from './render-event.ts';

const event = (type: CoreEvent['type'], payload: unknown): CoreEvent => ({
  seq: 1,
  taskId: 't',
  runId: 'r',
  type,
  ts: 0,
  payload,
});

describe('renderCoreEvent', () => {
  it('renders agent output as one-liners', () => {
    expect(renderCoreEvent(event('run.output', { kind: 'message', channel: 'answer', text: 'a\nb' }))).toBe(
      'agent: a b',
    );
    expect(renderCoreEvent(event('run.output', { kind: 'terminal', command: 'npm test', exitCode: 1 }))).toBe(
      'terminal $ npm test (exit 1)',
    );
    expect(
      renderCoreEvent(event('run.output', { kind: 'done', stopReason: 'end_turn', finalText: '' })),
    ).toBe('done: end_turn');
  });

  it('shows why a run ended badly', () => {
    expect(
      renderCoreEvent(
        event('run.ended', { state: 'timed_out', error: { kind: 'timeout', message: 'idle' } }),
      ),
    ).toBe('run ended: timed_out - timeout: idle');
  });

  it('skips events that are not worth a line', () => {
    expect(renderCoreEvent(event('task.created', {}))).toBeUndefined();
  });
});

describe('singleLine', () => {
  it('strips terminal escape sequences and truncates', () => {
    expect(singleLine('x\u001b[31mred\u001b[0m')).not.toContain('\u001b');
    expect(singleLine('y'.repeat(500), 10)).toBe(`${'y'.repeat(10)}…`);
  });
});
