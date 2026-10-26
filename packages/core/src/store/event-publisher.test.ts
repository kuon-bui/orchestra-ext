import type { CoreEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createEventPublisher } from './event-publisher.ts';

let fx: StoreFixture;
beforeEach(() => {
  fx = createStoreFixture();
});
afterEach(() => fx.cleanup());

const draft = (payload: unknown) => ({ taskId: fx.taskId, type: 'run.output' as const, ts: 1, payload });

describe('event publisher', () => {
  it('emits appended events in order after the commit', () => {
    const bus = createEventBus();
    const delivered: { event: CoreEvent; inTransaction: boolean }[] = [];
    bus.on('*', (event) => delivered.push({ event, inTransaction: fx.store.db.sqlite.isTransaction }));
    const result = createEventPublisher(fx.store, bus).transact((append) => {
      append(draft('one'));
      append(draft('two'));
      expect(delivered).toEqual([]);
      return 'value';
    });
    expect(result).toBe('value');
    expect(delivered.map((d) => d.event.payload)).toEqual(['one', 'two']);
    expect(delivered.every((d) => !d.inTransaction)).toBe(true);
    expect(delivered.map((d) => d.event.seq)).toEqual(fx.store.events.since(0).map((e) => e.seq));
  });

  it('emits nothing and stores nothing when the transaction fails', () => {
    const bus = createEventBus();
    const delivered: CoreEvent[] = [];
    bus.on('*', (e) => delivered.push(e));
    expect(() =>
      createEventPublisher(fx.store, bus).transact((append) => {
        append(draft('lost'));
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(delivered).toEqual([]);
    expect(fx.store.events.since(0)).toEqual([]);
  });

  it('redacts secrets in payloads before storing and emitting', () => {
    const bus = createEventBus();
    const delivered: CoreEvent[] = [];
    bus.on('*', (e) => delivered.push(e));
    const secret = `sk-ant-api03-${'a1B2'.repeat(10)}`;
    createEventPublisher(fx.store, bus).transact((append) => append(draft({ text: `k ${secret}` })));
    expect(JSON.stringify(delivered)).not.toContain(secret);
    expect(JSON.stringify(fx.store.events.since(0))).not.toContain(secret);
  });
});
