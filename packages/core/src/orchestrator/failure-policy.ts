import type { ModelSource } from '@orchestra/protocol';
import type { RunOutcome } from './run-outcome.ts';

/** Spec section 13: what an agent's stop reason or error text says when it hit a rate limit or quota. */
export const UPSTREAM_RE = /rate limit|429|quota|503|overloaded/i;
export const RATE_LIMIT_RE = UPSTREAM_RE;

/** Spec section 13: waits before each retry of a rate-limited agent; after the last one it is replaced. */
export const RATE_LIMIT_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000];

/** How a run that did not succeed failed, in the terms of the spec section 13 error table. */
export type RunFailure =
  | 'not_authenticated'
  /** The session could not be started at all: not installed, spawn failed, unknown agent. */
  | 'unavailable'
  | 'timed_out'
  | 'cancelled'
  | 'rate_limited'
  | 'model_failed'
  | 'failed';

/** Why an agent counts as unavailable; a service message carries the agent's own line (`service_message: <line>`). */
export function unavailableDetail(outcome: RunOutcome): string {
  const message = outcome.error?.message ?? 'agent unavailable';
  const text = (outcome.error?.detail as { text?: unknown } | undefined)?.text;
  return message === 'service_message' && typeof text === 'string' ? `${message}: ${text}` : message;
}

export function classifyFailure(outcome: RunOutcome): RunFailure {
  if (outcome.error?.kind === 'model') {
    if (outcome.error.message === 'model_unavailable' || outcome.error.message === 'model_mismatch') {
      return 'model_failed';
    }
    return 'failed';
  }
  if (outcome.error?.kind === 'auth') return 'not_authenticated';
  if (outcome.error?.kind === 'unavailable') return 'unavailable';
  // Checked before the text: a timeout message carries its duration in ms, which may well contain "429".
  if (outcome.state === 'timed_out') return 'timed_out';
  if (outcome.state === 'cancelled') return 'cancelled';
  if (outcome.error?.kind !== 'crash') {
    const text = `${outcome.stopReason ?? ''}\n${outcome.error?.message ?? ''}`;
    if (UPSTREAM_RE.test(text)) return 'rate_limited';
  }
  return 'failed';
}

/** Retries already spent on one agent within one attempt at a subtask. */
export type RetryCounters = { failedRetries: number; rateLimitWaits: number };

export const NO_RETRIES: RetryCounters = { failedRetries: 0, rateLimitWaits: 0 };

export type NextStep =
  /** Run again on the same agent, from the last commit, after `delayMs`. */
  | { kind: 'retry'; delayMs: number }
  /** Give the subtask to another implementer. */
  | { kind: 'reassign'; reason: 'timed_out' | 'rate_limited' | 'model_unavailable' }
  | { kind: 'fail'; reason: string }
  /** Pause the task until the user signs the agent in. */
  | { kind: 'pause' }
  /** Mark the agent not ready and give the subtask to another implementer. */
  | { kind: 'unavailable'; detail: string }
  | { kind: 'switch_model' };

/** A crashed or otherwise failed run is retried this many times on the same agent (spec section 13). */
const FAILED_RETRIES = 1;

/** What follows a failed run, per the spec section 13 error table. */
export function nextStep(
  failure: RunFailure,
  outcome: RunOutcome,
  counters: RetryCounters,
  rateLimitDelaysMs: readonly number[] = RATE_LIMIT_DELAYS_MS,
  ctx?: { modelSource?: ModelSource; switchAvailable: boolean },
): { step: NextStep; counters: RetryCounters } {
  // Spec section 6.3: the existing rate-limit flow is waiting 30/60/120 s, then giving the subtask to another
  // agent; a model the user pinned is never left, so there the flow ends as `model_unavailable` instead.
  const waitThenGiveUp = (
    reason: 'rate_limited' | 'model_unavailable',
  ): { step: NextStep; counters: RetryCounters } => {
    const delayMs = rateLimitDelaysMs[counters.rateLimitWaits];
    if (delayMs === undefined) {
      const step: NextStep =
        ctx?.modelSource === 'task'
          ? { kind: 'fail', reason: 'model_unavailable' }
          : { kind: 'reassign', reason };
      return { step, counters };
    }
    return {
      step: { kind: 'retry', delayMs },
      counters: { ...counters, rateLimitWaits: counters.rateLimitWaits + 1 },
    };
  };
  switch (failure) {
    case 'model_failed': {
      // A pinned model that cannot be set is not waited for: the user decides (retry or reassign).
      if (ctx?.modelSource === 'task') {
        return { step: { kind: 'fail', reason: 'model_unavailable' }, counters };
      }
      if (ctx?.switchAvailable) return { step: { kind: 'switch_model' }, counters };
      return waitThenGiveUp('model_unavailable');
    }
    case 'not_authenticated':
      return { step: { kind: 'pause' }, counters };
    case 'unavailable':
      return {
        step: { kind: 'unavailable', detail: unavailableDetail(outcome) },
        counters,
      };
    case 'timed_out':
      return { step: { kind: 'reassign', reason: 'timed_out' }, counters };
    case 'cancelled':
      return { step: { kind: 'fail', reason: 'run_cancelled' }, counters };
    case 'rate_limited': {
      if (ctx?.modelSource !== 'task' && ctx?.switchAvailable) {
        return { step: { kind: 'switch_model' }, counters };
      }
      return waitThenGiveUp('rate_limited');
    }
    case 'failed': {
      if (counters.failedRetries < FAILED_RETRIES) {
        return {
          step: { kind: 'retry', delayMs: 0 },
          counters: { ...counters, failedRetries: counters.failedRetries + 1 },
        };
      }
      const why = outcome.error?.message ?? outcome.stopReason ?? outcome.state;
      return { step: { kind: 'fail', reason: `agent_failed: ${why}` }, counters };
    }
  }
}
