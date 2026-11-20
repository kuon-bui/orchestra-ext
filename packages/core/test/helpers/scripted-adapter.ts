import type { AgentEvent } from '@orchestra/protocol';
import type {
  AgentAdapter,
  AgentSession,
  SessionHooks,
  StartSessionOptions,
} from '../../src/agents/types.ts';

type Item =
  { kind: 'event'; event: AgentEvent; ack?: () => void } | { kind: 'end' } | { kind: 'fail'; error: unknown };
type Waiter = (item: Item) => void;

/**
 * An adapter whose single turn is driven by the test: `send` hands one event to the consumer and
 * resolves once the consumer has processed it and asked for the next one.
 */
export class ScriptedAdapter implements AgentAdapter {
  readonly id = 'scripted';
  readonly capabilities = { loadSession: false, permissions: true, usage: true, streaming: true };
  readonly closed: string[] = [];
  /** The text of every prompt sent to the session, in order (a follow-up is a second prompt in the session). */
  readonly prompts: string[] = [];
  hooks: SessionHooks | undefined;
  startOptions: StartSessionOptions | undefined;
  cancelled = false;

  private readonly inbox: Item[] = [];
  private waiter: Waiter | undefined;
  private releaseStart: (() => void) | undefined;
  private readonly startGate: Promise<void> | undefined;

  /** `gateStart`: `startSession` stays pending until `openStart()` is called. */
  constructor(options: { gateStart?: boolean } = {}) {
    if (options.gateStart) this.startGate = new Promise((resolve) => (this.releaseStart = resolve));
  }

  openStart(): void {
    this.releaseStart?.();
  }

  async healthCheck() {
    return { ready: true, installed: true, authenticated: true as const };
  }

  async startSession(opts: StartSessionOptions, hooks: SessionHooks): Promise<AgentSession> {
    this.hooks = hooks;
    this.startOptions = opts;
    hooks.onProcess?.(4242);
    await this.startGate;
    return {
      sessionId: 'scripted-session',
      pid: 4242,
      prompt: (input, signal) => {
        this.prompts.push(input.text);
        return this.run(signal);
      },
      cancel: async () => {
        this.cancelled = true;
        this.push({ kind: 'event', event: { kind: 'done', stopReason: 'cancelled', finalText: '' } });
      },
      close: async () => {
        this.closed.push('closed');
      },
    };
  }

  send(event: AgentEvent): Promise<void> {
    return new Promise((resolve) => {
      this.push({ kind: 'event', event, ack: resolve });
    });
  }

  end(): void {
    this.push({ kind: 'end' });
  }

  fail(error: unknown): void {
    this.push({ kind: 'fail', error });
  }

  private push(item: Item): void {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(item);
    } else this.inbox.push(item);
  }

  private next(): Promise<Item> {
    const queued = this.inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => (this.waiter = resolve));
  }

  private async *run(signal: AbortSignal): AsyncGenerator<AgentEvent> {
    signal.addEventListener('abort', () => void this.cancelFromSignal(), { once: true });
    for (;;) {
      const item = await this.next();
      if (item.kind === 'end') return;
      if (item.kind === 'fail') throw item.error;
      yield item.event;
      // Resumed: the consumer finished handling the event it got.
      item.ack?.();
      if (item.event.kind === 'done' && item.event.stopReason === 'cancelled') return;
    }
  }

  private async cancelFromSignal(): Promise<void> {
    this.cancelled = true;
    this.push({ kind: 'event', event: { kind: 'done', stopReason: 'cancelled', finalText: '' } });
  }
}
