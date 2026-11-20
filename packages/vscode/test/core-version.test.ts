import { describe, expect, it } from 'vitest';
import { compareVersions, olderCoreNotice } from '../src/core-version.ts';

describe('compareVersions', () => {
  it('compares x.y.z numerically and ignores a pre-release suffix', () => {
    expect(compareVersions('0.2.0', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('0.3.0-beta.1', '0.3.0')).toBe(0);
    expect(compareVersions('0.3', '0.3.0')).toBe(0);
  });
});

describe('olderCoreNotice', () => {
  it('olderCoreNotice is undefined for equal or newer cores', () => {
    expect(olderCoreNotice('0.3.0', '0.3.0')).toBeUndefined();
    expect(olderCoreNotice('0.4.0', '0.3.0')).toBeUndefined();
  });

  it('olderCoreNotice names both versions', () => {
    expect(olderCoreNotice('0.2.0', '0.3.0')).toBe(
      'Orchestra core v0.2.0 is older than this extension, some features are unavailable. Close the other IDE windows on this repo (or let the core go idle) and reopen the board to start the newer core.',
    );
  });
});
