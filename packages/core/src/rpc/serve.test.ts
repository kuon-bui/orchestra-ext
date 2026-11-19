import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { runCli } from '../cli/cli.ts';
import type { CliIo } from '../cli/io.ts';
import { coreLockPath, readCoreLock, releaseCoreLock } from './lock.ts';
import { connectOrSpawn } from './client.ts';
import { runServe } from './serve.ts';
import { CORE_VERSION } from '../index.ts';

let repo: TempRepo;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-serve-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
});

afterEach(() => {
  releaseCoreLock(repo.path);
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  const sink = (into: string[]) => {
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => into.push(chunk.toString('utf8')));
    return stream;
  };
  const io: CliIo = { stdin, stdout: sink(out), stderr: sink(err) };
  return { io, stdout: () => out.join(''), stderr: () => err.join('') };
}

describe('orchestra serve CLI', () => {
  it('fails with code 2 when --repo is missing', async () => {
    const { io, stderr } = capture();
    const code = await runCli(['serve'], io);
    expect(code).toBe(2);
    expect(stderr()).toContain('--repo is required');
  });

  it('starts server, writes core.lock, accepts RPC and shuts down on idle', async () => {
    const { io, stdout } = capture();
    // Run serve with short idle timeout (100ms)
    const servePromise = runCli(
      ['serve', '--repo', repo.path, '--idle-timeout-sec', '0.2'],
      io,
    );

    // Give it a moment to write lock
    let lock: ReturnType<typeof readCoreLock>;
    for (let i = 0; i < 40; i++) {
      lock = readCoreLock(repo.path);
      if (lock && lock.port > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(lock).toBeDefined();
    expect(lock!.port).toBeGreaterThan(0);
    expect(existsSync(coreLockPath(repo.path))).toBe(true);

    // Connect via RPC client
    const client = await connectOrSpawn(repo.path, { spawnAllowed: false });
    const listRes = await client.call('task.list', {});
    expect(listRes).toHaveProperty('items');
    await client.close();

    // After client closes, server should shut down due to idle timeout
    const exitCode = await servePromise;
    expect(exitCode).toBe(0);
    expect(stdout()).toContain('Orchestra core listening on');
    expect(existsSync(coreLockPath(repo.path))).toBe(false);
  });

  it('fails immediately when another core is already running on the repo', async () => {
    const { io: io1 } = capture();
    const serve1 = runCli(['serve', '--repo', repo.path, '--idle-timeout-sec', '0.5'], io1);

    // Wait for first core to be listening
    let lock: ReturnType<typeof readCoreLock>;
    for (let i = 0; i < 40; i++) {
      lock = readCoreLock(repo.path);
      if (lock && lock.port > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(lock).toBeDefined();
    expect(lock!.port).toBeGreaterThan(0);

    // Now attempt to run a second core on the same repo
    const { io: io2, stderr: err2 } = capture();
    const code2 = await runCli(['serve', '--repo', repo.path], io2);
    expect(code2).toBe(3);
    expect(err2()).toContain('Another Orchestra core is already running');

    // First server completes when idle timeout expires
    const exit1 = await serve1;
    expect(exit1).toBe(0);
  });

  it('publishes bound port in core lock when explicit --port is provided', async () => {
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (typeof addr === 'object' && addr !== null) {
          const p = addr.port;
          srv.close((err) => (err ? reject(err) : resolve(p)));
        } else {
          srv.close(() => reject(new Error('no address')));
        }
      });
    });

    const { io, stdout } = capture();
    const servePromise = runCli(
      ['serve', '--repo', repo.path, '--port', String(freePort), '--idle-timeout-sec', '0.2'],
      io,
    );

    const deadline = Date.now() + 5000;
    while (!stdout().includes('listening') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(stdout()).toContain(`listening on ws://127.0.0.1:${freePort}/rpc`);

    const lock = readCoreLock(repo.path);
    expect(lock).not.toBeNull();
    expect(lock?.port).toBe(freePort);

    // Verify client can connect to the explicitly specified port
    const client = await connectOrSpawn(repo.path, { spawnAllowed: false });
    const listRes = await client.call('task.list', {});
    expect(listRes).toHaveProperty('items');
    await client.close();

    const code = await servePromise;
    expect(code).toBe(0);
  });
});

describe('orchestra serve shim refresh (P3.4)', () => {
  async function serveOnce(shim: { dir: string; isSea: () => boolean; execPath: string }): Promise<void> {
    const { io } = capture();
    const done = runServe(['--repo', repo.path, '--idle-timeout-sec', '0.2'], io, { shim });
    for (let i = 0; i < 60; i++) {
      const lock = readCoreLock(repo.path);
      if (lock && lock.port > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    // The core only idles out after a client has connected once.
    const client = await connectOrSpawn(repo.path, { spawnAllowed: false });
    await client.close();
    expect(await done).toBe(0);
  }

  it('serve refreshes an existing stale shim at start and never creates one', async () => {
    const exe = path.join(home, 'orchestra-core.exe');
    writeFileSync(exe, 'NEW-CORE');
    const name = process.platform === 'win32' ? 'orchestra.exe' : 'orchestra';

    const empty = path.join(home, 'empty-bin');
    await serveOnce({ dir: empty, isSea: () => true, execPath: exe });
    expect(existsSync(empty)).toBe(false);

    const dir = path.join(home, 'bin');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name), 'OLD');
    writeFileSync(path.join(dir, 'orchestra.version'), '0.0.1');
    await serveOnce({ dir, isSea: () => true, execPath: exe });
    expect(readFileSync(path.join(dir, name), 'utf8')).toBe('NEW-CORE');
    expect(readFileSync(path.join(dir, 'orchestra.version'), 'utf8').trim()).toBe(CORE_VERSION);
   }, 20_000);
});
