import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGY_HINT,
  AGY_SESSION_MODES,
  SERVICE_MESSAGE_DETECTORS,
  detectAgyServiceMessage,
  resolveAgyCommand,
} from './agy-executable.ts';

const never = (): boolean => false;

describe.runIf(process.platform === 'win32')('resolveAgyCommand (PATH on Windows)', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-agy-')));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('prefers agy.exe on PATH on win32', () => {
    writeFileSync(path.join(dir, 'agy.exe'), '');
    const found = resolveAgyCommand({
      env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      platform: 'win32',
      homedir: 'C:\\nohome',
      isFile: () => true,
    });
    expect(found.toLowerCase()).toBe(path.join(dir, 'agy.exe').toLowerCase());
  });

  it('ignores agy.cmd on PATH on win32', () => {
    writeFileSync(path.join(dir, 'agy.cmd'), '@echo off\r\n');
    expect(
      resolveAgyCommand({
        env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        platform: 'win32',
        homedir: 'C:\\nohome',
        isFile: never,
      }),
    ).toBe('agy');
  });
});

describe('resolveAgyCommand (fallbacks)', () => {
  it('falls back to ~/.gemini/bin/agy.exe', () => {
    const expected = path.win32.join('C:\\Users\\me', '.gemini', 'bin', 'agy.exe');
    const seen: string[] = [];
    const found = resolveAgyCommand({
      env: { PATH: '' },
      platform: 'win32',
      homedir: 'C:\\Users\\me',
      isFile: (p) => {
        seen.push(p);
        return p === expected;
      },
    });
    expect(found).toBe(expected);
    expect(seen).toEqual([expected]);
  });

  it('falls back to ~/.gemini/bin/agy on linux', () => {
    const expected = '/home/me/.gemini/bin/agy';
    expect(
      resolveAgyCommand({ env: { PATH: '' }, platform: 'linux', homedir: '/home/me', isFile: (p) => p === expected }),
    ).toBe(expected);
  });

  it('returns bare agy when nothing is found', () => {
    expect(resolveAgyCommand({ env: { PATH: '' }, platform: 'linux', homedir: '/home/me', isFile: never })).toBe(
      'agy',
    );
    expect(resolveAgyCommand({ env: { PATH: '' }, platform: 'win32', homedir: 'C:\\me', isFile: never })).toBe('agy');
  });

  it('tells the user how to install and sign in', () => {
    expect(AGY_HINT).toBe('Install Antigravity CLI and sign in: run `agy acp --login` (or open `agy` once)');
  });
});

describe('detectAgyServiceMessage', () => {
  const BAN =
    '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal…';

  it('detects the G3 ban text', () => {
    expect(detectAgyServiceMessage(BAN)).toBe(BAN);
    expect(detectAgyServiceMessage(`\n  ${BAN}\nMore detail on a second line.\n`)).toBe(BAN);
  });

  it('matches each of the patterns and cuts the line to 200 characters', () => {
    expect(detectAgyServiceMessage('Please submit an appeal')).toBe('Please submit an appeal');
    expect(detectAgyServiceMessage('Blocked for violation of the terms of service')).toBe(
      'Blocked for violation of the terms of service',
    );
    expect(detectAgyServiceMessage(`This service has been disabled ${'x'.repeat(300)}`)).toHaveLength(200);
  });

  it('ignores an answer that only starts with ⚠', () => {
    expect(detectAgyServiceMessage('⚠ Careful: this changes the schema. Done.')).toBeUndefined();
  });

  it('ignores a normal report', () => {
    expect(detectAgyServiceMessage('Implementation complete. Added src/a.txt and ran the tests.')).toBeUndefined();
    expect(detectAgyServiceMessage('')).toBeUndefined();
  });

  it('is registered for agy only', () => {
    expect(SERVICE_MESSAGE_DETECTORS.agy).toBe(detectAgyServiceMessage);
    expect(Object.keys(SERVICE_MESSAGE_DETECTORS)).toEqual(['agy']);
  });
});

describe('AGY_SESSION_MODES', () => {
  it('read_only maps to default (plan mode injects /plan into the prompt)', () => {
    expect(AGY_SESSION_MODES).toEqual({ read_only: 'default', ask: 'default', allow_listed: 'default' });
  });
});
