import type { CoreEvent } from '@orchestra/protocol';
import type { EventBus } from '../util/event-bus.ts';
import { stringifyRedacted } from '../util/redact.ts';
import type { Store } from './index.ts';

export type NewEvent = Omit<CoreEvent, 'seq'>;

export type EventPublisher = {
  /**
   * Runs `fn` in one store transaction. Events appended through `append` are emitted on the bus, in
   * order, only after the transaction committed (nothing is emitted when it rolls back).
   */
  transact<T>(fn: (append: (event: NewEvent) => CoreEvent) => T): T;
};

// Agent output may carry secrets; the transcript is redacted and so must be what the events table keeps.
function redactPayload(payload: unknown): unknown {
  return payload === undefined ? null : JSON.parse(stringifyRedacted(payload));
}

export function createEventPublisher(store: Pick<Store, 'db' | 'events'>, bus: EventBus): EventPublisher {
  return {
    transact(fn) {
      const appended: CoreEvent[] = [];
      const result = store.db.transaction(() =>
        fn((event) => {
          const stored = store.events.append({ ...event, payload: redactPayload(event.payload) });
          appended.push(stored);
          return stored;
        }),
      );
      for (const event of appended) bus.emit(event);
      return result;
    },
  };
}
