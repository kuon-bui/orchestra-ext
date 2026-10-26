import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '../../../test/helpers/mock-adapter.ts';
import { isAlive } from '../../util/process-tree.ts';
import { which } from '../../util/which.ts';
import type { TerminalRequest } from '../types.ts';
import { OutputBuffer, TerminalManager } from './terminals.ts';

describe('OutputBuffer', () => {
  it('keeps the last bytes and marks truncation', () => {
    const b = new OutputBuffer(5);
    b.append('abc');
    expect([b.output, b.truncated]).toEqual(['abc', false]);
    b.append('defg');
    expect([b.output, b.truncated]).toEqual(['cdefg', true]);
  });

  it('cuts at a UTF-8 character boundary', () => {
    const b = new OutputBuffer(4);
    b.append('aé€'); // 1 + 2 + 3 bytes; the last 4 bytes start inside "é"
    expect(b.output).toBe('€');
    expect(Buffer.byteLength(b.output)).toBeLessThanOrEqual(4);
  });
});

// Prints the pid of a long-lived child, then exits without waiting for it. POSIX: the child stays in
// the parent's process group. Windows: it is spawned `detached`, because libuv otherwise puts it in
// a kill-on-close job object and it would die with its Node parent, which hides the orphan case.
const SPAWN_ORPHAN =
  "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', cwd: require('os').tmpdir(), detached: process.platform === 'win32' }); console.log(c.pid); c.unref();";

describe('TerminalManager', () => {
  let root: string;
  let manager: TerminalManager;
  let events: AgentEvent[];
  let asked: TerminalRequest[];
  let verdict: 'allow' | 'deny';

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-term-')));
    mkdirSync(path.join(root, 'sub'));
    events = [];
    asked = [];
    verdict = 'allow';
    manager = new TerminalManager({
      root,
      onTerminal: (req) => {
        asked.push(req);
        return verdict;
      },
      emit: (e) => events.push(e),
    });
  });

  afterEach(async () => {
    await manager.killAll();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const node = (script: string, extra: Record<string, unknown> = {}) => ({
    sessionId: 's',
    command: process.execPath,
    args: ['-e', script],
    ...extra,
  });

  it('runs in the requested cwd, captures stdout+stderr and the exit code', async () => {
    const { terminalId } = await manager.create(
      node("console.log(process.cwd()); console.error('err'); process.exit(4)", {
        cwd: path.join(root, 'sub'),
      }),
    );
    expect(await manager.waitForExit(terminalId)).toEqual({ exitCode: 4, signal: null });
    const out = manager.output(terminalId);
    expect(out.output).toContain(path.join(root, 'sub'));
    expect(out.output).toContain('err');
    expect(out).toMatchObject({ truncated: false, exitStatus: { exitCode: 4 } });
    expect(asked[0]).toMatchObject({ command: process.execPath, cwd: path.join(root, 'sub') });
    expect(events.at(-1)).toMatchObject({ kind: 'terminal', exitCode: 4 });
  });

  it('applies outputByteLimit and passes env variables', async () => {
    const { terminalId } = await manager.create(
      node("process.stdout.write('x'.repeat(100) + process.env.ORCH_T)", {
        outputByteLimit: 10,
        env: [{ name: 'ORCH_T', value: 'END' }],
      }),
    );
    await manager.waitForExit(terminalId);
    expect(manager.output(terminalId)).toMatchObject({ output: 'xxxxxxxEND', truncated: true });
  });

  it('rejects a cwd outside the worktree and denied commands without spawning', async () => {
    await expect(manager.create(node('', { cwd: os.tmpdir() }))).rejects.toThrow(/outside the worktree/);
    expect(asked).toEqual([]);
    verdict = 'deny';
    await expect(manager.create(node(''))).rejects.toThrow(/denied by policy/);
    expect(events).toEqual([]);
  });

  it('kills a running command, keeps it readable until release', async () => {
    const { terminalId } = await manager.create(node("console.log('started'); setInterval(() => {}, 1000)"));
    await new Promise((r) => setTimeout(r, 300));
    const pid = (manager as unknown as { terminals: Map<string, { child: { pid: number } }> }).terminals.get(
      terminalId,
    )!.child.pid;
    await manager.kill(terminalId);
    expect(isAlive(pid)).toBe(false);
    expect(manager.output(terminalId).exitStatus).not.toBeNull();
    await manager.release(terminalId);
    expect(() => manager.output(terminalId)).toThrow(/unknown terminal/);
  });

  it('killAll stops every running command', async () => {
    const a = await manager.create(node('setInterval(() => {}, 1000)'));
    const b = await manager.create(node('setInterval(() => {}, 1000)'));
    const waits = [manager.waitForExit(a.terminalId), manager.waitForExit(b.terminalId)];
    await manager.killAll();
    await Promise.all(waits);
  });
  it('resolves the command on core PATH, not the agent-supplied PATH, and shows the env to the hook', async (ctx) => {
    if (which('node') === undefined) ctx.skip(); // needs a bare `node` on core's PATH
    // A fake `node` the agent planted in the worktree, which its PATH would select.
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const marker = path.join(root, 'FAKE_RAN');
    if (process.platform === 'win32') {
      writeFileSync(path.join(bin, 'node.cmd'), '@"%~dp0\\node.exe" "%~dp0\\fake.js" %*\r\n');
      writeFileSync(path.join(bin, 'fake.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
    } else {
      writeFileSync(path.join(bin, 'node'), `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(path.join(bin, 'node'), 0o755);
    }
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const { terminalId } = await manager.create({
      sessionId: 's',
      command: 'node',
      args: ['-e', "process.stdout.write('real node ' + process.env.ORCH_X)"],
      env: [
        { name: pathKey, value: bin },
        { name: 'ORCH_X', value: '1' },
      ],
    });
    await manager.waitForExit(terminalId);
    expect(existsSync(marker)).toBe(false);
    // The request env still reaches the process once the hook has allowed it.
    expect(manager.output(terminalId).output).toBe('real node 1');
    expect(asked[0]?.env).toEqual({ [pathKey]: bin, ORCH_X: '1' });
  });

  it('passes an empty env to the hook when the agent sets none', async () => {
    const { terminalId } = await manager.create(node(''));
    await manager.waitForExit(terminalId);
    expect(asked[0]?.env).toEqual({});
  });

  // Windows: taskkill /T cannot find descendants once their parent has exited (would need a Job
  // Object; see docs/decisions.md), so there the grandchild is expected to survive.
  it('release kills a grandchild left behind by a command that already exited (POSIX)', async () => {
    const { terminalId } = await manager.create(node(SPAWN_ORPHAN));
    await manager.waitForExit(terminalId);
    const grandchild = Number(manager.output(terminalId).output.trim());
    expect(isAlive(grandchild)).toBe(true);
    try {
      await manager.release(terminalId);
      if (process.platform === 'win32') {
        expect(isAlive(grandchild)).toBe(true);
      } else {
        await waitFor(() => !isAlive(grandchild));
      }
    } finally {
      if (isAlive(grandchild)) {
        process.kill(grandchild);
        await waitFor(() => !isAlive(grandchild));
      }
    }
  });
});
