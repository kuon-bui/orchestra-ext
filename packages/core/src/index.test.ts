import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { CORE_VERSION } from './index.ts';

describe('@orchestra/core', () => {
  it('imports @orchestra/protocol without a build step', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    // Release Please bumps it (x-release-please-version) together with the manifest.
    const manifest = JSON.parse(readFileSync(new URL('../../../.release-please-manifest.json', import.meta.url), 'utf8'));
    expect(CORE_VERSION).toBe(manifest['.']);
  });
});
