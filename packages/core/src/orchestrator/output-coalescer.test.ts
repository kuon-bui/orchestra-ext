import type { AgentEvent } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../../test/helpers/fake-clock.ts';
import { createOutputCoalescer } from './output-coalescer.ts';

function setup(windowMs = 50) {
  const clock = createFakeClock();
  const batches: AgentEvent[][] = [];
  const coalescer = createOutputCoalescer({ clock, windowMs, emit: (batch) => batches.push(batch) });
  return { clock, batches, coalescer };
}

const say = (text: string, channel: 'answer' | 'thought' = 'answer'): AgentEvent => ({
  kind: 'message',
  channel,
  text,
});

describe('output coalescer', () => {
  it('joins consecutive chunks of one channel inside the window into one event', () => {
    const { clock, batches, coalescer } = setup();
    coalescer.push(say('Hel'));
    clock.advance(20);
    coalescer.push(say('lo '));
    clock.advance(20);
    coalescer.push(say('world'));
    expect(batches).toEqual([]);
    clock.advance(10);
    expect(batches).toEqual([[say('Hello world')]]);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('measures the window from the first chunk, so a steady stream is still split', () => {
    const { clock, batches, coalescer } = setup();
    coalescer.push(say('a'));
    clock.advance(30);
    coalescer.push(say('b'));
    clock.advance(30);
    coalescer.push(say('c'));
    clock.advance(60);
    expect(batches).toEqual([[say('ab')], [say('c')]]);
  });

  it('flushes pending text before any other event, keeping order', () => {
    const { batches, coalescer } = setup();
    const tool: AgentEvent = { kind: 'tool_call', id: 't1', title: 'Edit', status: 'running' };
    coalescer.push(say('before'));
    coalescer.push(tool);
    coalescer.push(say('after'));
    coalescer.flush();
    expect(batches).toEqual([[say('before'), tool], [say('after')]]);
  });

  it('passes non-message events straight through', () => {
    const { clock, batches, coalescer } = setup();
    const usage: AgentEvent = { kind: 'usage', costUsd: 0.1 };
    coalescer.push(usage);
    expect(batches).toEqual([[usage]]);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('does not merge different channels', () => {
    const { batches, coalescer } = setup();
    coalescer.push(say('hm', 'thought'));
    coalescer.push(say('answer'));
    coalescer.flush();
    expect(batches).toEqual([[say('hm', 'thought')], [say('answer')]]);
  });

  it('flush with nothing pending emits nothing and cancels the timer', () => {
    const { clock, batches, coalescer } = setup();
    coalescer.flush();
    coalescer.push(say('x'));
    coalescer.flush();
    clock.advance(100);
    expect(batches).toEqual([[say('x')]]);
  });
});
