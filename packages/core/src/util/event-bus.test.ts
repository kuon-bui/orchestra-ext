import type { CoreEvent } from '@orchestra/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createEventBus } from './event-bus.ts';

const event = (type: CoreEvent['type'], seq = 1): CoreEvent => ({
  seq,
  taskId: 't',
  type,
  ts: 1,
  payload: null,
});

describe('event bus', () => {
  it('delivers to listeners of the type and to wildcard listeners', () => {
    const bus = createEventBus();
    const started = vi.fn();
    const all = vi.fn();
    bus.on('run.started', started);
    bus.on('*', all);
    bus.emit(event('run.started'));
    bus.emit(event('run.ended', 2));
    expect(started).toHaveBeenCalledTimes(1);
    expect(all.mock.calls.map(([e]) => e.type)).toEqual(['run.started', 'run.ended']);
  });

  it('stops delivering after off', () => {
    const bus = createEventBus();
    const listener = vi.fn();
    bus.on('run.output', listener);
    bus.off('run.output', listener);
    bus.emit(event('run.output'));
    expect(listener).not.toHaveBeenCalled();
  });

  it('isolates a throwing listener and reports it', () => {
    const onError = vi.fn();
    const bus = createEventBus(onError);
    const after = vi.fn();
    bus.on('*', () => {
      throw new Error('bad listener');
    });
    bus.on('*', after);
    expect(() => bus.emit(event('run.started'))).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ type: 'run.started' }));
  });

  it('lets a listener unsubscribe itself while being called', () => {
    const bus = createEventBus();
    const second = vi.fn();
    const first = () => bus.off('*', first);
    bus.on('*', first);
    bus.on('*', second);
    bus.emit(event('run.started'));
    expect(second).toHaveBeenCalledTimes(1);
  });
});
