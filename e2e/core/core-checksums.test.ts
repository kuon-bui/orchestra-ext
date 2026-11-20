import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(rootDir, 'scripts/core-checksums.mjs');
const TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const fileOf = (t: string) => `orchestra-core-${t}${t === 'win32-x64' ? '.exe' : ''}`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-checksums-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(...extra: string[]) {
  const out = path.join(dir, 'core-checksums.json');
  execFileSync(
    process.execPath,
    [SCRIPT, dir, '--repo', 'kuon-bui/orchestra-ext', '--tag', 'orchestra-v0.3.0', '--version', '0.3.0', '--out', out, ...extra],
    { stdio: 'pipe' },
  );
  return JSON.parse(readFileSync(out, 'utf8'));
}

describe('scripts/core-checksums.mjs (P3.10)', () => {
  it('writes url, sha256 and size for all five targets', () => {
    for (const t of TARGETS) writeFileSync(path.join(dir, fileOf(t)), `core for ${t}`);
    // Other release files in the same directory are ignored.
    writeFileSync(path.join(dir, 'orchestra-vscode-0.3.0-linux-x64.vsix'), 'vsix');

    const table = run();
    expect(table.version).toBe('0.3.0');
    expect(Object.keys(table.targets).sort()).toEqual([...TARGETS].sort());
    for (const t of TARGETS) {
      const content = `core for ${t}`;
      expect(table.targets[t]).toEqual({
        url: `https://github.com/kuon-bui/orchestra-ext/releases/download/orchestra-v0.3.0/${fileOf(t)}`,
        sha256: createHash('sha256').update(content).digest('hex'),
        size: Buffer.byteLength(content),
      });
    }
  });

  it('fails when a target is missing', () => {
    for (const t of TARGETS.slice(1)) writeFileSync(path.join(dir, fileOf(t)), 'x');
    expect(() => run()).toThrow(/win32-x64/);
  });

  it('fails without the required options', () => {
    expect(() => execFileSync(process.execPath, [SCRIPT, dir], { stdio: 'pipe' })).toThrow(/--repo/);
  });
});
