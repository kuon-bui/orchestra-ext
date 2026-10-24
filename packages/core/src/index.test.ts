import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { CORE_VERSION } from './index.ts';

describe('@orchestra/core', () => {
  it('imports @orchestra/protocol without a build step', () => {
    expect(PROTOCOL_VERSION).toBe('0.0.0');
    expect(CORE_VERSION).toBe('0.0.0');
  });
});
