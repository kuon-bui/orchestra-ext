import { describe, expect, it } from 'vitest';
import {
  ErrorCodes,
  EVENT_TYPES,
  OrchestraError,
  PROTOCOL_VERSION,
  REVIEW_DECISIONS,
  RPC_METHODS,
  RUN_KINDS,
  RUN_STATES,
  SUBTASK_STATES,
  TASK_MODES,
  TASK_STATES,
} from './index.ts';
import type { CoreEvent } from './index.ts';

describe('@orchestra/protocol constants', () => {
  it('uses an integer protocol version', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('lists the state enums from the spec', () => {
    expect(TASK_STATES).toHaveLength(10);
    expect(SUBTASK_STATES).toEqual(
      expect.arrayContaining(['blocked', 'skipped', 'cancelled', 'failed', 'changes_requested']),
    );
    expect(SUBTASK_STATES).not.toContain('paused');
    expect(RUN_STATES).toEqual([
      'queued',
      'starting',
      'running',
      'succeeded',
      'failed',
      'cancelled',
      'timed_out',
    ]);
    expect(RUN_KINDS).toEqual(['plan', 'implement', 'review', 'fix', 'integrate_fix']);
    expect(TASK_MODES).toEqual(['auto', 'step']);
    expect(REVIEW_DECISIONS).toEqual(['merge', 'keep_branch', 'request_changes', 'reject']);
  });

  it('covers every method and notification type of spec section 9', () => {
    expect(RPC_METHODS).toHaveLength(29);
    expect(RPC_METHODS).toEqual(
      expect.arrayContaining([
        'hello',
        'task.create',
        'ui.reveal',
        'config.reload',
        'plan.forecast',
        'chatHosts.preview',
        'chatHosts.apply',
        'task.continue',
        'task.events',
      ]),
    );
    expect(EVENT_TYPES).toHaveLength(17);
    expect(EVENT_TYPES).toContain('ui.reveal_requested');
  });

  it('types a core event', () => {
    const event: CoreEvent = { seq: 1, taskId: null, type: 'agent.health_changed', ts: 0, payload: {} };
    expect(event.taskId).toBeNull();
  });
});

describe('OrchestraError', () => {
  it('maps names to JSON-RPC codes', () => {
    expect(ErrorCodes).toEqual({
      Unauthorized: -32001,
      NotFound: -32002,
      InvalidState: -32003,
      PlanInvalid: -32004,
      AgentUnavailable: -32005,
      VersionConflict: -32006,
      NoIdeClient: -32007,
      InvalidParams: -32602,
    });
  });

  it('carries code and data', () => {
    const err = new OrchestraError(ErrorCodes.PlanInvalid, 'bad plan', [
      '/subtasks must NOT have fewer than 1 items',
    ]);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('OrchestraError');
    expect(err.code).toBe(-32004);
    expect(err.data).toEqual(['/subtasks must NOT have fewer than 1 items']);
  });
});
