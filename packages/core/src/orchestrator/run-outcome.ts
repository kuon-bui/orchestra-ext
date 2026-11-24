import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { AgentEvent, RunState } from '@orchestra/protocol';
import { AgentCrashedError, ModelSelectionError, RunTimeoutError } from '../agents/errors.ts';
import { HeadlessNoAnswerError } from '../agents/headless/headless-session.ts';

/**
 * `unavailable`: the agent cannot be launched at all (not installed, cannot be spawned). Other startup
 * failures (`startup_timeout`, `agent_exited`, `session_failed`, ...) are `other`: they may well pass.
 */
export type RunErrorKind = 'timeout' | 'crash' | 'auth' | 'unavailable' | 'model' | 'other';

/** `AgentUnavailable` reasons meaning the agent's executable cannot be started. */
const CANNOT_LAUNCH: readonly string[] = ['command_not_found', 'spawn_failed', 'mode_unavailable'];

export type RunOutcome = {
  state: RunState;
  stopReason?: string;
  finalText: string;
  error?: { kind: RunErrorKind; message: string; detail?: unknown };
};

type DoneEvent = Extract<AgentEvent, { kind: 'done' }>;

export type RunEnd = {
  /** The `done` event, when the agent produced one (a timeout yields `done{error}` before the throw). */
  done?: DoneEvent;
  /** What iterating the session threw, or what starting it threw. */
  error?: unknown;
  /** Answer text seen so far; the result when the agent never reached `done`. */
  partialText: string;
};

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Maps how a run ended onto its terminal state (spec §13 error table). */
export function classifyRunEnd({ done, error, partialText }: RunEnd): RunOutcome {
  const base = { stopReason: done?.stopReason, finalText: done?.finalText ?? partialText };

  if (error instanceof ModelSelectionError) {
    return {
      ...base,
      state: 'failed',
      error: {
        kind: 'model',
        message: error.reason,
        detail: {
          reason: error.reason,
          requested: error.requested,
          actual: error.actual,
          details: error.details,
        },
      },
    };
  }
  if (error instanceof RunTimeoutError) {
    return {
      ...base,
      state: 'timed_out',
      error: {
        kind: 'timeout',
        message: error.message,
        detail: { timeout: error.kind, timeoutMs: error.timeoutMs, killed: error.killed },
      },
    };
  }
  if (error instanceof AgentCrashedError) {
    return {
      ...base,
      state: 'failed',
      error: {
        kind: 'crash',
        message: error.message,
        detail: { exitCode: error.exitCode, signal: error.signal, stderrTail: error.stderrTail },
      },
    };
  }
  if (error instanceof HeadlessNoAnswerError) {
    return {
      ...base,
      state: 'failed',
      error: { kind: 'other', message: error.message, detail: { stderrTail: error.stderrTail } },
    };
  }
  if (error !== undefined) {
    const startFailure = error instanceof OrchestraError && error.code === ErrorCodes.AgentUnavailable;
    const auth = startFailure && error.message === 'not_authenticated';
    // Only an agent that cannot be launched at all is unavailable; a slow or failed startup is transient.
    const unavailable = startFailure && CANNOT_LAUNCH.includes(error.message);
    return {
      ...base,
      state: 'failed',
      error: {
        kind: auth ? 'auth' : unavailable ? 'unavailable' : 'other',
        message: errorMessage(error),
        detail: error instanceof OrchestraError ? error.data : undefined,
      },
    };
  }
  if (done === undefined) {
    return {
      ...base,
      state: 'failed',
      error: { kind: 'other', message: 'agent ended the turn without a result' },
    };
  }
  if (done.stopReason === 'end_turn') return { ...base, state: 'succeeded' };
  if (done.stopReason === 'cancelled') return { ...base, state: 'cancelled' };
  // max_tokens, refusal, error: the turn did not complete, so the work is not trusted as done.
  return {
    ...base,
    state: 'failed',
    error: { kind: 'other', message: `agent stopped with ${done.stopReason}` },
  };
}
