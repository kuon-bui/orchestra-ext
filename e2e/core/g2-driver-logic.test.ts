import { describe, expect, it } from 'vitest';
import {
  budgetResumeStep,
  cleanupInstructions,
  MAX_BUDGET_RESUMES,
  parsePause,
  pendingPause,
  pollResumeAccepted,
  resumeAccepted,
  clickAnsweringPermissions,
  pollRetryAccepted,
  retryAccepted,
  retryStep,
} from '../../scripts/g2/driver-logic.mjs';

const ev = (seq: number, type: string, payload: Record<string, unknown>) => ({
  seq,
  type,
  payload_json: JSON.stringify(payload),
});

describe('retryAccepted', () => {
  const events = [
    ev(10, 'subtask.state_changed', { key: 'S1', from: 'in_progress', to: 'failed', reason: 'invalid_report' }),
    ev(11, 'subtask.state_changed', { key: 'S2', from: 'failed', to: 'ready', reason: 'user retry' }),
    ev(12, 'subtask.state_changed', { key: 'S1', from: 'failed', to: 'ready', reason: 'user retry' }),
  ];

  it('is true once the core moved that subtask from failed/blocked to ready by a user retry after the click', () => {
    expect(retryAccepted(events, 'S1', 10)).toBe(true);
  });

  it('ignores other subtasks, other transitions and events from before the click', () => {
    expect(retryAccepted(events, 'S1', 12)).toBe(false);
    expect(retryAccepted(events.slice(0, 2), 'S1', 0)).toBe(false);
    expect(retryAccepted([ev(13, 'subtask.state_changed', { key: 'S1', from: 'failed', to: 'ready', reason: 'deps' })], 'S1', 0)).toBe(
      false,
    );
  });
});

describe('retryStep', () => {
  it('retries a subtask that has not been retried yet', () => {
    expect(retryStep([], 'S1')).toEqual({ action: 'retry' });
  });

  it('stops with "failed again" for a subtask whose one retry was already accepted', () => {
    const step = retryStep([{ key: 'S1', accepted: true }], 'S1');
    expect(step.action).toBe('stop');
    expect(step.action === 'stop' && step.reason).toMatch(/S1 failed again after its one retry/);
  });

  it('retries another subtask independently', () => {
    expect(retryStep([{ key: 'S1', accepted: true }], 'S2')).toEqual({ action: 'retry' });
  });
});

describe('cleanupInstructions', () => {
  it('names the IDE and core processes and the temp folders, with Windows commands', () => {
    const text = cleanupInstructions({
      platform: 'win32',
      idePid: 111,
      corePid: 222,
      tmpRoot: 'C:\\t\\orchestra-g2-x',
      repoPath: 'C:\\t\\orchestra-sample-y\\sample-repo',
    });
    expect(text).toContain('taskkill /PID 111 /T /F');
    expect(text).toContain('taskkill /PID 222 /T /F');
    expect(text).toContain('C:\\t\\orchestra-g2-x');
    expect(text).toContain('C:\\t\\orchestra-sample-y');
  });

  it('builds POSIX paths and kill commands for a POSIX platform, whatever OS runs the driver (P2.18 F2)', () => {
    const text = cleanupInstructions({
      platform: 'linux',
      idePid: 111,
      corePid: 222,
      tmpRoot: '/tmp/orchestra-g2-x',
      // A backslash is an ordinary file name character on POSIX, not a separator.
      repoPath: '/tmp/orchestra-sample-y/sample\\repo',
    });
    expect(text).toContain('kill 111');
    expect(text).toContain('kill 222');
    expect(text).not.toContain('taskkill');
    expect(text).toContain('/tmp/orchestra-g2-x');
    expect(text).toContain('and /tmp/orchestra-sample-y (sample repo)');
  });

  it('warns that the core keeps running the task and its agents until the core is killed', () => {
    const text = cleanupInstructions({ platform: 'win32', idePid: 1, corePid: 222, tmpRoot: 'C:\\t', repoPath: 'C:\\s\\r' });
    expect(text).toMatch(/core keeps running the task/);
    expect(text).toMatch(/agents .*may still be running and using quota/);
    expect(text).toMatch(/Killing the core stops them: taskkill \/PID 222 \/T \/F/);
  });

  it('says how to stop running agents when the core pid is unknown', () => {
    const text = cleanupInstructions({ platform: 'win32', idePid: 111, tmpRoot: 'C:\\t', repoPath: 'C:\\s\\r' });
    expect(text).toMatch(/core keeps running the task/);
    expect(text).toMatch(/orchestra-core/);
  });

  it('uses kill on other platforms and says when the core pid is unknown', () => {
    const text = cleanupInstructions({ platform: 'linux', idePid: 111, tmpRoot: '/tmp/g', repoPath: '/tmp/s/sample-repo' });
    expect(text).toContain('kill 111');
    expect(text).toMatch(/core: no core\.lock/);
  });
});

describe('clickAnsweringPermissions', () => {
  const setup = (opts: { pending: boolean[]; failFirst?: boolean }) => {
    const calls: Array<{ selector: string; timeout: number | undefined }> = [];
    const pending = [...opts.pending];
    let clicks = 0;
    return {
      calls,
      deps: {
        answerPermission: async () => pending.shift() ?? false,
        rawClick: async (selector: string, timeout?: number) => {
          calls.push({ selector, timeout });
          if (opts.failFirst && clicks++ === 0) throw new Error('blocked by modal');
        },
      },
    };
  };

  it('keeps the full 10 s timeout when no permission is pending', async () => {
    const { calls, deps } = setup({ pending: [false] });
    await clickAnsweringPermissions(deps, '#x');
    expect(calls).toEqual([{ selector: '#x', timeout: 10_000 }]);
  });

  it('does not retry a click that failed with no permission pending', async () => {
    const { calls, deps } = setup({ pending: [false, false], failFirst: true });
    await expect(clickAnsweringPermissions(deps, '#x')).rejects.toThrow('blocked by modal');
    expect(calls).toEqual([{ selector: '#x', timeout: 10_000 }]);
  });

  it('uses a short first try only after answering a pending permission, then clicks again after the next one', async () => {
    const { calls, deps } = setup({ pending: [true, true], failFirst: true });
    await clickAnsweringPermissions(deps, '#x');
    expect(calls).toEqual([
      { selector: '#x', timeout: 5_000 },
      { selector: '#x', timeout: 10_000 },
    ]);
  });

  it('answers a permission that popped up during a full-length click and clicks again', async () => {
    const { calls, deps } = setup({ pending: [false, true], failFirst: true });
    await clickAnsweringPermissions(deps, '#x');
    expect(calls.map((c) => c.timeout)).toEqual([10_000, 10_000]);
  });
});

describe('pollRetryAccepted', () => {
  const accepted = [ev(21, 'subtask.state_changed', { key: 'S1', from: 'failed', to: 'ready', reason: 'user retry' })];
  const fakeClock = () => {
    let now = 0;
    return { now: () => now, sleep: async (ms: number) => void (now += ms) };
  };

  it('treats a DB read error as "not yet", logs it and keeps polling', async () => {
    const clock = fakeClock();
    const logs: string[] = [];
    let reads = 0;
    const ok = await pollRetryAccepted({
      read: () => {
        reads++;
        if (reads < 3) throw new Error('database is locked');
        return accepted;
      },
      key: 'S1',
      sinceSeq: 20,
      timeoutMs: 15_000,
      log: (m) => logs.push(m),
      ...clock,
    });
    expect(ok).toBe(true);
    expect(reads).toBe(3);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/database is locked/);
  });

  it('returns false when no accepted retry shows up before the timeout, even if every read fails', async () => {
    const clock = fakeClock();
    const ok = await pollRetryAccepted({
      read: () => {
        throw new Error('SQLITE_BUSY');
      },
      key: 'S1',
      sinceSeq: 20,
      timeoutMs: 1_000,
      log: () => {},
      ...clock,
    });
    expect(ok).toBe(false);
    expect(clock.now()).toBeGreaterThanOrEqual(1_000);
  });

  it('passes sinceSeq to the read and ignores rows of other subtasks', async () => {
    const clock = fakeClock();
    const seen: number[] = [];
    const ok = await pollRetryAccepted({
      read: (since) => {
        seen.push(since);
        return [ev(21, 'subtask.state_changed', { key: 'S2', from: 'failed', to: 'ready', reason: 'user retry' })];
      },
      key: 'S1',
      sinceSeq: 20,
      timeoutMs: 500,
      log: () => {},
      ...clock,
    });
    expect(ok).toBe(false);
    expect(new Set(seen)).toEqual(new Set([20]));
  });
});

describe('parsePause', () => {
  it('reads a budget pause with its metric and amounts', () => {
    const json = JSON.stringify({
      from: 'running',
      to: 'paused',
      pausedFrom: 'running',
      reason: 'budget_exceeded: usd',
      metric: 'usd',
      current: 5.88,
      limit: 5,
    });
    expect(parsePause(json)).toEqual({ budget: true, reason: 'budget_exceeded: usd', metric: 'usd', current: 5.88, limit: 5 });
  });

  it('takes the metric from the reason when the payload has none', () => {
    expect(parsePause(JSON.stringify({ to: 'paused', reason: 'budget_exceeded: tokens' }))).toEqual({
      budget: true,
      reason: 'budget_exceeded: tokens',
      metric: 'tokens',
    });
  });

  it('reads a user pause and an unreadable payload as non-budget pauses', () => {
    expect(parsePause(JSON.stringify({ to: 'paused', reason: 'user pause' }))).toEqual({ budget: false, reason: 'user pause' });
    expect(parsePause('{not json')).toEqual({ budget: false, reason: 'unknown' });
  });
});

describe('pendingPause', () => {
  const pause = ev(30, 'task.state_changed', { from: 'running', to: 'paused', reason: 'budget_exceeded: usd', metric: 'usd', current: 0.02, limit: 0.015 });

  it('is the last task state change when it went to paused, with its seq', () => {
    expect(pendingPause([ev(10, 'task.state_changed', { from: 'planning', to: 'running' }), pause])).toEqual({
      seq: 30,
      budget: true,
      reason: 'budget_exceeded: usd',
      metric: 'usd',
      current: 0.02,
      limit: 0.015,
    });
  });

  it('is null when the task already left the pause (the board is behind) or never paused', () => {
    expect(pendingPause([pause, ev(31, 'task.state_changed', { from: 'paused', to: 'running', reason: 'user resume' })])).toBeNull();
    expect(pendingPause([])).toBeNull();
  });
});

describe('budgetResumeStep', () => {
  const budget = { budget: true, reason: 'budget_exceeded: usd', metric: 'usd', current: 5.88, limit: 5 };
  const resumed = { metric: 'usd', current: 5.88, limit: 5, newLimit: 11 };

  it('allows two budget resumes per run', () => {
    expect(MAX_BUDGET_RESUMES).toBe(2);
    expect(budgetResumeStep([], budget)).toEqual({ action: 'resume' });
    expect(budgetResumeStep([resumed], budget)).toEqual({ action: 'resume' });
  });

  it('stops at a third budget pause', () => {
    const step = budgetResumeStep([resumed, resumed], budget);
    expect(step.action).toBe('stop');
    expect(step.action === 'stop' && step.reason).toMatch(/budget pause 3 \(usd 5\.88 of 5\): the driver resumes at most 2/);
  });

  it('stops at any other pause', () => {
    const step = budgetResumeStep([], { budget: false, reason: 'user pause' });
    expect(step.action).toBe('stop');
    expect(step.action === 'stop' && step.reason).toMatch(/paused \(user pause\).*only budget pauses/);
  });
});

describe('resumeAccepted / pollResumeAccepted', () => {
  const resumedRow = ev(41, 'task.state_changed', { from: 'paused', to: 'running', reason: 'user resume', budget: { maxUsd: 11 } });

  it('is true once the task left paused for running, integrating or planning after the click', () => {
    expect(resumeAccepted([resumedRow], 40)).toBe(true);
    expect(resumeAccepted([ev(41, 'task.state_changed', { from: 'paused', to: 'integrating' })], 40)).toBe(true);
    expect(resumeAccepted([resumedRow], 41)).toBe(false);
    expect(resumeAccepted([ev(41, 'task.state_changed', { from: 'paused', to: 'cancelled' })], 40)).toBe(false);
    expect(resumeAccepted([ev(41, 'task.state_changed', { from: 'running', to: 'paused' })], 40)).toBe(false);
  });

  it('polls the DB until the resume shows up, treating read errors as "not yet"', async () => {
    let now = 0;
    let reads = 0;
    const logs: string[] = [];
    const ok = await pollResumeAccepted({
      read: (since) => {
        expect(since).toBe(40);
        reads++;
        if (reads === 1) throw new Error('database is locked');
        return reads < 3 ? [] : [resumedRow];
      },
      sinceSeq: 40,
      timeoutMs: 15_000,
      log: (m) => logs.push(m),
      sleep: async (ms) => void (now += ms),
      now: () => now,
    });
    expect(ok).toBe(true);
    expect(logs).toHaveLength(1);
  });

  it('returns false at the timeout', async () => {
    let now = 0;
    const ok = await pollResumeAccepted({
      read: () => [],
      sinceSeq: 40,
      timeoutMs: 1_000,
      log: () => {},
      sleep: async (ms) => void (now += ms),
      now: () => now,
    });
    expect(ok).toBe(false);
  });
});
