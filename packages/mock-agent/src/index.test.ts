import { describe, expect, it } from 'vitest';
import { MOCK_AGENT_NAME } from './index.ts';

describe('@orchestra/mock-agent', () => {
  it('exports its agent name', () => {
    expect(MOCK_AGENT_NAME).toBe('orchestra-mock-agent');
  });
});
