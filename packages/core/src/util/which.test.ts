import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandResolutionError, parseNodeCmdShim, resolveCommand, which } from './which.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-which-')));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js" %*
`;

const PNPM_SHIM = `@SETLOCAL
@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=C:\\x\\node_modules"
) ELSE (
  @SET "NODE_PATH=C:\\x\\node_modules;%NODE_PATH%"
)
@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\..\\@zed-industries\\codex-acp\\bin\\codex-acp.js" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\..\\@zed-industries\\codex-acp\\bin\\codex-acp.js" %*
)
`;

describe('parseNodeCmdShim', () => {
  it('finds the script of an npm shim', () => {
    expect(parseNodeCmdShim('C:\\bin\\claude-agent-acp.cmd', NPM_SHIM)).toBe(
      'C:\\bin\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js',
    );
  });

  it('finds the script of a pnpm shim', () => {
    expect(parseNodeCmdShim('C:\\repo\\node_modules\\.bin\\codex-acp.CMD', PNPM_SHIM)).toBe(
      'C:\\repo\\node_modules\\@zed-industries\\codex-acp\\bin\\codex-acp.js',
    );
  });

  it('rejects batch files that are not Node shims', () => {
    expect(parseNodeCmdShim('C:\\bin\\x.cmd', '@echo off\r\ncall other.bat %*\r\n')).toBeUndefined();
    expect(parseNodeCmdShim('C:\\bin\\x.cmd', '"%~dp0\\python.exe" "%~dp0\\x.py" %*')).toBeUndefined();
  });
});

describe.runIf(process.platform === 'win32')('which (Windows rules)', () => {
  const env = (extra: Record<string, string> = {}) => ({
    Path: dir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...extra,
  });

  it('tries PATHEXT extensions and finds names case-insensitively in the env', () => {
    writeFileSync(path.join(dir, 'tool.CMD'), '');
    // Extensions come from PATHEXT (lower-cased); the file system is case-insensitive.
    expect(which('tool', { env: env(), platform: 'win32' })?.toLowerCase()).toBe(
      path.join(dir, 'tool.cmd').toLowerCase(),
    );
    expect(which('tool.cmd', { env: env(), platform: 'win32' })).toBe(path.join(dir, 'tool.cmd'));
    expect(which('missing', { env: env(), platform: 'win32' })).toBeUndefined();
  });

  it('ignores relative PATH entries and never searches the current directory', () => {
    writeFileSync(path.join(dir, 'planted.exe'), '');
    expect(
      which('planted', { env: { Path: '.', PATHEXT: '.EXE' }, platform: 'win32', cwd: dir }),
    ).toBeUndefined();
  });

  it('resolves explicit paths with extensions', () => {
    writeFileSync(path.join(dir, 'agent.exe'), '');
    expect(which(path.join(dir, 'agent'), { env: env(), platform: 'win32' })).toBe(
      path.join(dir, 'agent.exe'),
    );
  });
});

describe('resolveCommand', () => {
  it.runIf(process.platform === 'win32')('runs a Node .cmd shim through the current Node', () => {
    const target = path.join(dir, 'pkg', 'bin.js');
    mkdirSync(path.dirname(target));
    writeFileSync(target, '');
    writeFileSync(path.join(dir, 'agent.cmd'), `@"%~dp0\\node.exe" "%~dp0\\pkg\\bin.js" %*\r\n`);
    expect(resolveCommand('agent', ['--acp'], { env: { Path: dir, PATHEXT: '.CMD' } })).toEqual({
      file: process.execPath,
      args: [target, '--acp'],
    });
  });

  it.runIf(process.platform === 'win32')('runs a Node .cmd shim through node on PATH inside a SEA', () => {
    const target = path.join(dir, 'pkg', 'bin.js');
    mkdirSync(path.dirname(target));
    writeFileSync(target, '');
    writeFileSync(path.join(dir, 'agent.cmd'), `@"%~dp0\\node.exe" "%~dp0\\pkg\\bin.js" %*\r\n`);
    const nodeDir = path.join(dir, 'nodejs');
    mkdirSync(nodeDir);
    const node = path.join(nodeDir, 'node.exe');
    writeFileSync(node, '');
    const env = { Path: `${dir};${nodeDir}`, PATHEXT: '.EXE;.CMD' };
    // process.execPath is the core binary there, which is not Node.
    expect(resolveCommand('agent', ['--acp'], { env, isSea: () => true })).toEqual({
      file: node,
      args: [target, '--acp'],
    });
    expect(() =>
      resolveCommand('agent', [], { env: { Path: dir, PATHEXT: '.CMD' }, isSea: () => true }),
    ).toThrow(/Node\.js/);
  });

  it.runIf(process.platform === 'win32')('refuses other batch files', () => {
    writeFileSync(path.join(dir, 'evil.bat'), '@echo off\r\ndel /q *\r\n');
    expect(() => resolveCommand('evil', [], { env: { Path: dir, PATHEXT: '.BAT' } })).toThrow(
      CommandResolutionError,
    );
  });

  it.runIf(process.platform !== 'win32')('requires the executable bit on POSIX', () => {
    const file = path.join(dir, 'agent');
    writeFileSync(file, '#!/bin/sh\n');
    expect(which('agent', { env: { PATH: dir } })).toBeUndefined();
    chmodSync(file, 0o755);
    expect(resolveCommand('agent', ['x'], { env: { PATH: dir } })).toEqual({ file, args: ['x'] });
  });

  it('passes absolute executables through and reports unknown commands', () => {
    expect(resolveCommand(process.execPath, ['-v'])).toEqual({ file: process.execPath, args: ['-v'] });
    expect(() => resolveCommand('orchestra-no-such-cli', [])).toThrow(/command not found/);
  });
});
