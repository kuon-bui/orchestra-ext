import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { vsixTarget } from '../../scripts/vsix-target.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('vsixTarget and .vscodeignore', () => {
  it('maps the five supported (platform, arch) pairs correctly', () => {
    expect(vsixTarget('win32', 'x64')).toBe('win32-x64');
    expect(vsixTarget('linux', 'x64')).toBe('linux-x64');
    expect(vsixTarget('linux', 'arm64')).toBe('linux-arm64');
    expect(vsixTarget('darwin', 'x64')).toBe('darwin-x64');
    expect(vsixTarget('darwin', 'arm64')).toBe('darwin-arm64');
  });

  it('throws on unsupported platforms or architectures', () => {
    expect(() => vsixTarget('win32', 'arm64')).toThrow(/unsupported/i);
    expect(() => vsixTarget('freebsd', 'x64')).toThrow(/unsupported/i);
    expect(() => vsixTarget('sunos', 'x64')).toThrow(/unsupported/i);
  });

  it('.vscodeignore excludes src/**, test/**, and test-integration/**', () => {
    const ignorePath = path.join(rootDir, 'packages/vscode/.vscodeignore');
    const content = readFileSync(ignorePath, 'utf8');
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => !l.startsWith('#') && l.length > 0);
    expect(lines).toContain('src/**');
    expect(lines).toContain('test/**');
    expect(lines).toContain('test-integration/**');
  });
});
