import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
