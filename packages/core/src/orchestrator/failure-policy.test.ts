import { describe, expect, it } from 'vitest';
import { NO_RETRIES, RATE_LIMIT_DELAYS_MS, classifyFailure, nextStep } from './failure-policy.ts';
import type { RunOutcome } from './run-outcome.ts';

const outcome = (over: Partial<RunOutcome>): RunOutcome => ({ state: 'failed', finalText: '', ...over });

describe('classifyFailure', () => {
  it.each<[string, RunOutcome, string]>([
    ['auth error', outcome({ error: { kind: 'auth', message: 'not_authenticated' } }), 'not_authenticated'],
    [
      'timeout whose duration contains 429',
      outcome({
        state: 'timed_out',
        error: { kind: 'timeout', message: 'agent idle timeout after 4290 ms' },
      }),
      'timed_out',
    ],
    [
      'agent that cannot start',
      outcome({ error: { kind: 'unavailable', message: 'command_not_found (429)' } }),
      'unavailable',
    ],
    ['cancel', outcome({ state: 'cancelled', stopReason: 'cancelled' }), 'cancelled'],
    [
      'rate limit in the error text',
      outcome({ error: { kind: 'other', message: 'session/prompt failed: Rate limit reached' } }),
      'rate_limited',
    ],
    ['HTTP 429', outcome({ error: { kind: 'other', message: 'upstream returned 429' } }), 'rate_limited'],
    ['quota stop reason', outcome({ stopReason: 'quota_exceeded' }), 'rate_limited'],
    [
      'crash, whatever its text',
      outcome({ error: { kind: 'crash', message: 'agent exited unexpectedly (exit code 429)' } }),
      'failed',
    ],
    [
      'refusal',
      outcome({ stopReason: 'refusal', error: { kind: 'other', message: 'agent stopped' } }),
      'failed',
    ],
    [
      '503 service unavailable',
      outcome({ error: { kind: 'other', message: 'HTTP 503 Service Unavailable' } }),
      'rate_limited',
    ],
    ['overloaded', outcome({ error: { kind: 'other', message: 'model is overloaded' } }), 'rate_limited'],
    [
      'model_unavailable',
      outcome({ error: { kind: 'model', message: 'model_unavailable' } }),
      'model_failed',
    ],
    ['model_mismatch', outcome({ error: { kind: 'model', message: 'model_mismatch' } }), 'model_failed'],
    ['model_unsupported', outcome({ error: { kind: 'model', message: 'model_unsupported' } }), 'failed'],
  ])('%s', (_name, o, expected) => {
    expect(classifyFailure(o)).toBe(expected);
  });
});

describe('nextStep', () => {
  const failed = outcome({ error: { kind: 'crash', message: 'boom' } });

  it('retries a failed run once on the same agent, then fails the subtask', () => {
    const first = nextStep('failed', failed, NO_RETRIES);
    expect(first.step).toEqual({ kind: 'retry', delayMs: 0 });
    expect(nextStep('failed', failed, first.counters).step).toEqual({
      kind: 'fail',
      reason: 'agent_failed: boom',
    });
  });

  it('waits 30, 60 and 120 s for a rate limit and then reassigns', () => {
    let counters = NO_RETRIES;
    const delays: number[] = [];
    for (;;) {
      const next = nextStep('rate_limited', failed, counters);
      counters = next.counters;
      if (next.step.kind !== 'retry') {
        expect(next.step).toEqual({ kind: 'reassign', reason: 'rate_limited' });
        break;
      }
      delays.push(next.step.delayMs);
    }
    expect(delays).toEqual([30_000, 60_000, 120_000]);
    expect(delays).toEqual(RATE_LIMIT_DELAYS_MS);
  });

  it('takes injected rate-limit delays', () => {
    expect(nextStep('rate_limited', failed, NO_RETRIES, [5]).step).toEqual({ kind: 'retry', delayMs: 5 });
  });

  it('reassigns a timeout, pauses for a login and fails a cancelled run', () => {
    expect(nextStep('timed_out', failed, NO_RETRIES).step).toEqual({ kind: 'reassign', reason: 'timed_out' });
    expect(nextStep('not_authenticated', failed, NO_RETRIES).step).toEqual({ kind: 'pause' });
    expect(nextStep('cancelled', failed, NO_RETRIES).step).toEqual({ kind: 'fail', reason: 'run_cancelled' });
  });

  it('reports an agent that cannot start as unavailable with its reason', () => {
    const o = outcome({ error: { kind: 'unavailable', message: 'command_not_found' } });
    expect(nextStep('unavailable', o, NO_RETRIES).step).toEqual({
      kind: 'unavailable',
      detail: 'command_not_found',
    });
  });

  it('adds the agent line to the detail of a service message', () => {
    const o = outcome({
      error: { kind: 'unavailable', message: 'service_message', detail: { text: 'This service has been disabled' } },
    });
    expect(nextStep('unavailable', o, NO_RETRIES).step).toEqual({
      kind: 'unavailable',
      detail: 'service_message: This service has been disabled',
    });
  });

  it('keeps the crash and rate-limit budgets apart', () => {
    const afterWait = nextStep('rate_limited', failed, NO_RETRIES).counters;
    expect(nextStep('failed', failed, afterWait).step).toEqual({ kind: 'retry', delayMs: 0 });
  });

  it('switch_model only for soft sources with budget left', () => {
    const modelFailedOutcome = outcome({ error: { kind: 'model', message: 'model_unavailable' } });
    expect(
      nextStep('model_failed', modelFailedOutcome, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource: 'auto',
        switchAvailable: true,
      }).step,
    ).toEqual({ kind: 'switch_model' });

    expect(
      nextStep('rate_limited', failed, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource: 'auto',
        switchAvailable: true,
      }).step,
    ).toEqual({ kind: 'switch_model' });

    expect(
      nextStep('rate_limited', failed, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource: 'task',
        switchAvailable: true,
      }).step.kind,
    ).toBe('retry');
  });

  /** Runs `failure` until the step stops being a retry; the delays waited and the step that ended it. */
  const untilSpent = (
    failure: 'rate_limited' | 'model_failed',
    outcomeOf: RunOutcome,
    modelSource: 'auto' | 'task',
  ) => {
    let counters = NO_RETRIES;
    const delays: number[] = [];
    for (;;) {
      const next = nextStep(failure, outcomeOf, counters, RATE_LIMIT_DELAYS_MS, {
        modelSource,
        switchAvailable: false,
      });
      counters = next.counters;
      if (next.step.kind !== 'retry') return { delays, step: next.step };
      delays.push(next.step.delayMs);
    }
  };

  it('soft source with no switch left: model_failed and rate_limited wait 30/60/120 s, then reassign', () => {
    const modelFailedOutcome = outcome({ error: { kind: 'model', message: 'model_unavailable' } });
    expect(untilSpent('model_failed', modelFailedOutcome, 'auto')).toEqual({
      delays: [30_000, 60_000, 120_000],
      step: { kind: 'reassign', reason: 'model_unavailable' },
    });
    expect(untilSpent('rate_limited', failed, 'auto')).toEqual({
      delays: [30_000, 60_000, 120_000],
      step: { kind: 'reassign', reason: 'rate_limited' },
    });
  });

  it('pinned source: a rate limit is waited out, then ends as model_unavailable instead of a reassign', () => {
    expect(untilSpent('rate_limited', failed, 'task')).toEqual({
      delays: [30_000, 60_000, 120_000],
      step: { kind: 'fail', reason: 'model_unavailable' },
    });
  });

  it('task-pinned model failure → fail model_unavailable', () => {
    const modelFailedOutcome = outcome({ error: { kind: 'model', message: 'model_unavailable' } });
    expect(
      nextStep('model_failed', modelFailedOutcome, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource: 'task',
        switchAvailable: true,
      }).step,
    ).toEqual({ kind: 'fail', reason: 'model_unavailable' });
  });
});
