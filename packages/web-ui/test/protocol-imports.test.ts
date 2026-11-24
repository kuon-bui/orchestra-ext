import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_KINDS } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { KIND_ORDER } from '../src/components/ContinueDialog.tsx';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

describe('web-ui imports from @orchestra/protocol', () => {
  // The IDE webviews run under a CSP without 'unsafe-eval'. The package barrel also loads validate.ts, which
  // compiles Ajv validators with `new Function` at import time: the bundle then throws before React renders and
  // the board stays blank. Runtime values must come from a subpath that has no validators.
  it('takes only types from the package barrel', () => {
    const offenders = sourceFiles(SRC).filter((file) =>
      /^import\s+(?!type\b)[^;]*?from\s+'@orchestra\/protocol';/m.test(readFileSync(file, 'utf8')),
    );
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
  });
});

describe('web-ui copies of the protocol run kinds', () => {
  // The bundle cannot import RUN_KINDS at runtime (the CSP rule above), so ContinueDialog keeps its own list.
  it('ContinueDialog KIND_ORDER has exactly the members of RUN_KINDS', () => {
    expect([...KIND_ORDER].sort()).toEqual([...RUN_KINDS].sort());
    expect(new Set(KIND_ORDER).size).toBe(KIND_ORDER.length);
  });
});
