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

describe('render-event re-exports', () => {
  it('still renders agent output', () => {
    expect(renderCoreEvent(event('run.output', { kind: 'message', channel: 'answer', text: 'a\nb' }))).toBe(
      'agent: a b',
    );
  });

  it('still strips escapes', () => {
    expect(singleLine('x\u001b[31mred\u001b[0m')).not.toContain('\u001b');
  });
});
