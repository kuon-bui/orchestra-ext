import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { cspViolationsInDir } from '../../../scripts/csp-guard.mjs';

const WEB_UI = fileURLToPath(new URL('..', import.meta.url));
const outDir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-web-ui-bundle-'));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe('web-ui bundle under the webview CSP (P2.18 D6)', () => {
  // The IDE webview CSP has no 'unsafe-eval'. A dependency that compiles code at runtime (Ajv through the protocol
  // barrel did) throws before React renders and the board stays blank. Checked on the real production bundle.
  it('contains no new Function( and no eval(', { timeout: 120_000 }, async () => {
    await build({
      root: WEB_UI,
      configFile: path.join(WEB_UI, 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    });
    expect(cspViolationsInDir(outDir)).toEqual([]);
  });
});
