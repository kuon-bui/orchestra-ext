import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from './index.ts';

describe('@orchestra/protocol', () => {
  it('exports a protocol version', () => {
    expect(PROTOCOL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
