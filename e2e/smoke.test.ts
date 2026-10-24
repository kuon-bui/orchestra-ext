import { describe, expect, it } from 'vitest';
import { CORE_VERSION } from '@orchestra/core';
import { MOCK_AGENT_NAME } from '@orchestra/mock-agent';
import { PROTOCOL_VERSION } from '@orchestra/protocol';

describe('workspace wiring', () => {
  it('resolves every internal package from source', () => {
    expect([CORE_VERSION, MOCK_AGENT_NAME, PROTOCOL_VERSION]).toEqual([
      '0.0.0',
      'orchestra-mock-agent',
      '0.0.0',
    ]);
  });
});
