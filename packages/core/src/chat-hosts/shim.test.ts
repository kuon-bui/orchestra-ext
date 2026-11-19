import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installShim, isDirOnPath, refreshExistingShim, shimDir } from './shim.ts';

let tmp: string;
let dir: string;
let exe: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-shim-'));
  dir = path.join(tmp, 'bin');
  exe = path.join(tmp, 'orchestra-core.exe');
  writeFileSync(exe, 'NEW-CORE');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const read = (p: string) => readFileSync(p, 'utf8');

function seedShim(content: string, version: string | undefined): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'orchestra.exe'), content);
  if (version !== undefined) writeFileSync(path.join(dir, 'orchestra.version'), version);
}

const sea = { execPath: '', isSea: true, platform: 'win32' as const };

describe('installShim', () => {
  it('sea: copies execPath and writes the version file', () => {
    const res = installShim({ ...sea, execPath: exe, version: '0.3.0', dir });
    expect(res).toEqual({ path: path.join(dir, 'orchestra.exe'), status: 'written' });
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('NEW-CORE');
    expect(read(path.join(dir, 'orchestra.version')).trim()).toBe('0.3.0');
    expect(readdirSync(dir).sort()).toEqual(['orchestra.exe', 'orchestra.version']);
  });

  it('sea on linux names the shim orchestra', () => {
    const res = installShim({ ...sea, platform: 'linux', execPath: exe, version: '0.3.0', dir });
    expect(res.path).toBe(path.join(dir, 'orchestra'));
    expect(read(res.path)).toBe('NEW-CORE');
  });

  it('does not overwrite a newer shim', () => {
    seedShim('NEWER', '0.4.0');
    const res = installShim({ ...sea, execPath: exe, version: '0.3.0', dir });
    expect(res.status).toBe('newer-kept');
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('NEWER');
    expect(read(path.join(dir, 'orchestra.version')).trim()).toBe('0.4.0');
  });

  it('leaves a shim of the same version alone', () => {
    seedShim('SAME', '0.3.0');
    expect(installShim({ ...sea, execPath: exe, version: '0.3.0', dir }).status).toBe('up-to-date');
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('SAME');
  });

  it('rewrites an older shim', () => {
    seedShim('OLD', '0.2.9');
    expect(installShim({ ...sea, execPath: exe, version: '0.3.0', dir }).status).toBe('written');
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('NEW-CORE');
    expect(read(path.join(dir, 'orchestra.version')).trim()).toBe('0.3.0');
  });

  it('rewrites a shim without a version file', () => {
    seedShim('UNKNOWN', undefined);
    expect(installShim({ ...sea, execPath: exe, version: '0.3.0', dir }).status).toBe('written');
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('NEW-CORE');
  });

  it('locked target returns locked and leaves the old file', () => {
    seedShim('OLD', '0.2.0');
    for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
      const res = installShim({
        ...sea,
        execPath: exe,
        version: '0.3.0',
        dir,
        rename: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
      expect(res.status).toBe('locked');
      expect(read(path.join(dir, 'orchestra.exe'))).toBe('OLD');
      expect(read(path.join(dir, 'orchestra.version')).trim()).toBe('0.2.0');
      expect(readdirSync(dir).sort()).toEqual(['orchestra.exe', 'orchestra.version']);
    }
  });

  it('other rename errors are thrown and leave no temp file', () => {
    seedShim('OLD', '0.2.0');
    expect(() =>
      installShim({
        ...sea,
        execPath: exe,
        version: '0.3.0',
        dir,
        rename: () => {
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        },
      }),
    ).toThrow('ENOSPC');
    expect(readdirSync(dir).sort()).toEqual(['orchestra.exe', 'orchestra.version']);
  });

  it('non-sea writes a node script shim', () => {
    const main = path.join(tmp, 'main.ts');
    const win = installShim({
      execPath: 'C:/node/node.exe',
      isSea: false,
      platform: 'win32',
      version: '0.3.0',
      dir,
      mainPath: main,
    });
    expect(win).toEqual({ path: path.join(dir, 'orchestra.cmd'), status: 'script' });
    expect(read(win.path)).toBe(`@echo off\r\n"C:/node/node.exe" "${main}" %*\r\n`);
    expect(existsSync(path.join(dir, 'orchestra.version'))).toBe(false);

    const posixDir = path.join(tmp, 'posix');
    const sh = installShim({
      execPath: '/usr/bin/node',
      isSea: false,
      platform: 'linux',
      version: '0.3.0',
      dir: posixDir,
      mainPath: '/src/main.ts',
    });
    expect(sh).toEqual({ path: path.join(posixDir, 'orchestra'), status: 'script' });
    expect(read(sh.path)).toBe('#!/bin/sh\nexec "/usr/bin/node" "/src/main.ts" "$@"\n');
  });

  it('non-sea never replaces a binary shim that has the same name', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'orchestra'), 'BINARY');
    writeFileSync(path.join(dir, 'orchestra.version'), '0.3.0');
    const res = installShim({
      execPath: '/usr/bin/node',
      isSea: false,
      platform: 'linux',
      version: '0.3.0',
      dir,
      mainPath: '/m.ts',
    });
    expect(res.status).toBe('newer-kept');
    expect(read(path.join(dir, 'orchestra'))).toBe('BINARY');
  });
});

describe('refreshExistingShim', () => {
  it('refreshes an existing stale shim', () => {
    seedShim('OLD', '0.1.0');
    expect(refreshExistingShim({ ...sea, execPath: exe, version: '0.3.0', dir })?.status).toBe('written');
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('NEW-CORE');
  });

  it('never creates a shim', () => {
    expect(refreshExistingShim({ ...sea, execPath: exe, version: '0.3.0', dir })).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it('does nothing outside a single executable', () => {
    seedShim('OLD', '0.1.0');
    expect(
      refreshExistingShim({ ...sea, isSea: false, execPath: exe, version: '0.3.0', dir }),
    ).toBeUndefined();
    expect(read(path.join(dir, 'orchestra.exe'))).toBe('OLD');
  });
});

describe('shimDir', () => {
  it('uses %LOCALAPPDATA%\\Orchestra\\bin on win32', () => {
    expect(shimDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u')).toBe(
      path.win32.join('C:\\Users\\u\\AppData\\Local', 'Orchestra', 'bin'),
    );
    expect(shimDir({}, 'win32', 'C:\\Users\\u')).toBe(
      path.win32.join('C:\\Users\\u', 'AppData', 'Local', 'Orchestra', 'bin'),
    );
  });

  it('uses ~/.orchestra/bin elsewhere', () => {
    expect(shimDir({}, 'linux', '/home/u')).toBe('/home/u/.orchestra/bin');
  });
});

describe('isDirOnPath', () => {
  it('isDirOnPath is case-insensitive on win32', () => {
    const env = { Path: 'C:\\Windows;c:\\users\\u\\appdata\\local\\orchestra\\BIN\\' };
    expect(isDirOnPath('C:\\Users\\u\\AppData\\Local\\Orchestra\\bin', env, 'win32')).toBe(true);
    expect(isDirOnPath('C:\\Other', env, 'win32')).toBe(false);
  });

  it('is case-sensitive elsewhere', () => {
    const env = { PATH: '/usr/bin:/home/u/.orchestra/bin/' };
    expect(isDirOnPath('/home/u/.orchestra/bin', env, 'linux')).toBe(true);
    expect(isDirOnPath('/home/U/.orchestra/bin', env, 'linux')).toBe(false);
  });
});
