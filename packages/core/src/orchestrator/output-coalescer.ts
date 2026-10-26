import type { AgentEvent } from '@orchestra/protocol';
import type { Clock } from '../util/clock.ts';

type MessageEvent = Extract<AgentEvent, { kind: 'message' }>;

export type OutputCoalescer = {
  push(event: AgentEvent): void;
  /** Emits pending text now (run end, or before something else is written in order). */
  flush(): void;
};

export type OutputCoalescerOptions = {
  clock: Clock;
  windowMs: number;
  /** Receives events in order: at most one text event followed by the event that forced the flush. */
  emit(batch: AgentEvent[]): void;
};

/**
 * Spec §9: consecutive text chunks of one channel become a single `run.output` per window so clients
 * do not repaint per token. Any other event flushes the text first.
 */
export function createOutputCoalescer({ clock, windowMs, emit }: OutputCoalescerOptions): OutputCoalescer {
  let pending: MessageEvent | undefined;
  let timer: unknown;

  const takePending = (): AgentEvent[] => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    const taken = pending ? [pending] : [];
    pending = undefined;
    return taken;
  };

  function flush(): void {
    const batch = takePending();
    if (batch.length > 0) emit(batch);
  }

  return {
    push(event) {
      if (event.kind !== 'message') {
        emit([...takePending(), event]);
        return;
      }
      if (pending && pending.channel === event.channel) {
        pending = { ...pending, text: pending.text + event.text };
        return;
      }
      flush();
      pending = event;
      timer = clock.setTimeout(flush, windowMs);
    },
    flush,
  };
}
