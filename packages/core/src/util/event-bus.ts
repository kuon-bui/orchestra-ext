import type { CoreEvent, EventType } from '@orchestra/protocol';

export type EventListener = (event: CoreEvent) => void;

export type EventBus = {
  /** `'*'` receives every event. */
  on(type: EventType | '*', listener: EventListener): void;
  off(type: EventType | '*', listener: EventListener): void;
  emit(event: CoreEvent): void;
};

/** In-process fan-out of stored events. A throwing listener never affects the emitter or other listeners. */
export function createEventBus(onListenerError?: (error: unknown, event: CoreEvent) => void): EventBus {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    on(type, listener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(listener);
    },
    off(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(event) {
      // Snapshot so a listener that unsubscribes (or subscribes) while we iterate does not skew delivery.
      for (const listener of [...(listeners.get(event.type) ?? []), ...(listeners.get('*') ?? [])]) {
        try {
          listener(event);
        } catch (error) {
          onListenerError?.(error, event);
        }
      }
    },
  };
}
