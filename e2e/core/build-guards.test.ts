import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cspViolations, cspViolationsInDir } from '../../scripts/csp-guard.mjs';
import { assertBuildSeaSupported, SEA_NODE_VERSION } from '../../scripts/sea-node.mjs';
import { assertHostTarget } from '../../scripts/vsix-target.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('package-vsix refuses a cross-platform target (P2.18 D5)', () => {
  it('accepts the host target and refuses another one', () => {
    expect(() => assertHostTarget('win32-x64', { platform: 'win32', arch: 'x64' })).not.toThrow();
    expect(() => assertHostTarget('linux-x64', { platform: 'win32', arch: 'x64' })).toThrow(
      /--target linux-x64 does not match this machine \(win32-x64\)/,
    );
    expect(() => assertHostTarget('darwin-arm64', { platform: 'darwin', arch: 'x64' })).toThrow(
      /does not match/,
    );
  });

  it('lets an explicit --allow-cross through', () => {
    expect(() =>
      assertHostTarget('linux-x64', { platform: 'win32', arch: 'x64', allowCross: true }),
    ).not.toThrow();
  });
});

describe('build-sea needs a Node with --build-sea (P2.18 F1)', () => {
  it('passes when node --help lists --build-sea', () => {
    expect(() =>
      assertBuildSeaSupported('  --build-sea=...   Build a Node.js single executable', 'v25.9.0'),
    ).not.toThrow();
  });

  it('fails early naming the minimum version when it does not', () => {
    expect(() =>
      assertBuildSeaSupported('  --build-snapshot   Generate a snapshot blob', 'v24.22.2'),
    ).toThrow(/Node v24\.22\.2 has no --build-sea\. Build the SEA with Node >= 25\.9/);
    expect(SEA_NODE_VERSION).toBe('25.9.0');
  });
});

describe('webview CSP guard (P2.18 D6)', () => {
  it('finds new Function( and eval( but not look-alikes', () => {
    expect(cspViolations('const f = new Function("a", "return a")')).toEqual(['new Function(']);
    expect(cspViolations('x = eval ("1")')).toEqual(['eval (']);
    expect(cspViolations('retrieval(x); evaluate(y); obj.evalFoo()')).toEqual([]);
  });

  it('scans every .js file of a bundle folder', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-csp-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'assets', 'ok.js'), 'console.log(1)');
    writeFileSync(path.join(dir, 'assets', 'bad.js'), 'new Function("return this")()');
    writeFileSync(path.join(dir, 'assets', 'style.css'), 'eval(nothing)');
    expect(cspViolationsInDir(dir)).toEqual([
      { file: path.join(dir, 'assets', 'bad.js'), found: ['new Function('] },
    ]);
  });
});
