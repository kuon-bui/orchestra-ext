import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { classifyRunEnd } from './run-outcome.ts';

const startError = (reason: string) => new OrchestraError(ErrorCodes.AgentUnavailable, reason);

describe('classifyRunEnd startup failures', () => {
  it.each([
    ['command_not_found', 'unavailable'],
    ['spawn_failed', 'unavailable'],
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
});
