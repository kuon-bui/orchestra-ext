import { describe, expect, it } from 'vitest';
import { CORE_VERSION } from '@orchestra/core';
import { MOCK_AGENT_NAME } from '@orchestra/mock-agent';
import { PROTOCOL_VERSION } from '@orchestra/protocol';

describe('workspace wiring', () => {
  it('resolves every internal package from source', () => {
    expect([MOCK_AGENT_NAME, PROTOCOL_VERSION]).toEqual(['orchestra-mock-agent', 1]);
    expect(CORE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
