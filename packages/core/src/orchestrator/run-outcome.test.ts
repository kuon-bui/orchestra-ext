import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { ModelSelectionError } from '../agents/errors.ts';
import { classifyRunEnd } from './run-outcome.ts';

const startError = (reason: string) => new OrchestraError(ErrorCodes.AgentUnavailable, reason);

describe('classifyRunEnd startup failures', () => {
  it.each([
    ['command_not_found', 'unavailable'],
    ['spawn_failed', 'unavailable'],
    ['mode_unavailable', 'unavailable'],
    ['not_authenticated', 'auth'],
    // Transient: the agent can be launched, the attempt failed.
    ['startup_timeout', 'other'],
    ['agent_exited', 'other'],
    ['session_failed', 'other'],
    ['unsupported_protocol_version', 'other'],
    ['unknown_agent', 'other'],
  ])('%s is %s', (reason, kind) => {
    expect(classifyRunEnd({ error: startError(reason), partialText: '' })).toMatchObject({
      state: 'failed',
      error: { kind, message: reason },
    });
  });

  it('maps ModelSelectionError to error kind model with details', () => {
    const err = new ModelSelectionError('model_mismatch', 'b/y', 'b/y-2', { some: 'details' });
    expect(classifyRunEnd({ error: err, partialText: '' })).toEqual({
      state: 'failed',
      stopReason: undefined,
      finalText: '',
      error: {
        kind: 'model',
        message: 'model_mismatch',
        detail: {
          reason: 'model_mismatch',
          requested: 'b/y',
          actual: 'b/y-2',
          details: { some: 'details' },
        },
      },
    });
  });
});
