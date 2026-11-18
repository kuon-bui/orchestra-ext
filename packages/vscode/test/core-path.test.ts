import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveCorePath } from '../src/core-path.ts';

describe('resolveCorePath', () => {
  it('setting wins when it exists', () => {
    const existing = new Set(['/custom/core.exe']);
    const res = resolveCorePath({
      setting: '/custom/core.exe',
      extensionPath: '/ext',
      platform: 'win32',
      exists: (p) => existing.has(p.replace(/\\/g, '/')),
    });
    expect(res).toEqual({ ok: true, path: '/custom/core.exe' });
  });

  it('falls back to bin/orchestra-core.exe on win32 when setting is not set', () => {
    const defaultWin = path.join('/ext', 'bin', 'orchestra-core.exe');
    const existing = new Set([defaultWin.replace(/\\/g, '/')]);
    const res = resolveCorePath({
      extensionPath: '/ext',
      platform: 'win32',
      exists: (p) => existing.has(p.replace(/\\/g, '/')),
    });
    expect(res).toEqual({ ok: true, path: defaultWin });
  });

  it('falls back to bin/orchestra-core on linux/darwin when setting is not set', () => {
    const defaultPosix = path.join('/ext', 'bin', 'orchestra-core');
    const existing = new Set([defaultPosix.replace(/\\/g, '/')]);
    const res = resolveCorePath({
      extensionPath: '/ext',
      platform: 'linux',
      exists: (p) => existing.has(p.replace(/\\/g, '/')),
    });
    expect(res).toEqual({ ok: true, path: defaultPosix });
  });

  it('returns not_found with tried paths when neither setting nor bundled executable exists', () => {
    const res = resolveCorePath({
      setting: '/missing/setting/core.exe',
      extensionPath: '/ext',
      platform: 'win32',
      exists: () => false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('not_found');
      expect(res.tried).toHaveLength(2);
      expect(res.tried[0]).toBe('/missing/setting/core.exe');
      expect(res.tried[1]).toContain(path.join('bin', 'orchestra-core.exe'));
    }
  });
});

describe('resolveCorePath warnings', () => {
  it('warns when the configured core does not exist and the bundled one is used instead', () => {
    const bundled = path.join('/ext', 'bin', 'orchestra-core.exe');
    const res = resolveCorePath({
      setting: '/missing/core.exe',
      extensionPath: '/ext',
      platform: 'win32',
      exists: (p) => p === bundled,
    });
    expect(res).toEqual({
      ok: true,
      path: bundled,
      warning: 'orchestra.corePath "/missing/core.exe" does not exist; using the bundled core instead',
    });
  });

  it('has no warning when the configured core exists or none is configured', () => {
    const bundled = path.join('/ext', 'bin', 'orchestra-core.exe');
    const res = resolveCorePath({ extensionPath: '/ext', platform: 'win32', exists: (p) => p === bundled });
    expect(res).toEqual({ ok: true, path: bundled });
  });
});
