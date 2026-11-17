import { describe, expect, it } from 'vitest';
import { cleanupInstructions, retryAccepted, retryStep } from '../../scripts/g2/driver-logic.mjs';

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

  it('uses kill on other platforms and says when the core pid is unknown', () => {
    const text = cleanupInstructions({ platform: 'linux', idePid: 111, tmpRoot: '/tmp/g', repoPath: '/tmp/s/sample-repo' });
    expect(text).toContain('kill 111');
    expect(text).toMatch(/core: no core\.lock/);
  });
});
