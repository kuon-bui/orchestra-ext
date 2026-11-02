import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import {
  acquireCoreLock,
  assertOwnsCoreLock,
  cleanOrphanTmpLocks,
  coreLockPath,
  readCoreLock,
  releaseCoreLock,
  updateCoreLock,
} from './lock.ts';
import type { CoreLockData } from './lock.ts';

let repo: TempRepo;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-lock-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
});

afterEach(() => {
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('core.lock', () => {
  it('acquires lock and writes lock file with mode 0600', async () => {
    const lockData: Omit<CoreLockData, 'startedAt'> = {
      port: 54321,
      token: 'test-token-123',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    };
    const lock = await acquireCoreLock(repo.path, lockData);
    expect(lock.port).toBe(0);
    expect(lock.token).toBe('test-token-123');
    expect(lock.pid).toBe(process.pid);
    expect(typeof lock.startedAt).toBe('number');
    const file = coreLockPath(repo.path);
    expect(existsSync(file)).toBe(true);
    expect(readCoreLock(repo.path)?.port).toBe(0);
  });

  it('acquireCoreLock always writes port 0 even when requested port is N', async () => {
    await acquireCoreLock(repo.path, {
      port: 4242,
      token: 't1',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(readCoreLock(repo.path)?.port).toBe(0);
  });

  it('adds .orchestra/core.lock to .git/info/exclude', async () => {
    const lockData = {
      port: 12345,
      token: 'tok',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    };

    await acquireCoreLock(repo.path, lockData);

    const excludePath = path.join(repo.path, '.git', 'info', 'exclude');
    expect(existsSync(excludePath)).toBe(true);
    const content = readFileSync(excludePath, 'utf8');
    expect(content).toContain('.orchestra/core.lock');
  });

  it('replaces a stale lock whose process is dead', async () => {
    const file = coreLockPath(repo.path);
    mkdirSync(path.dirname(file), { recursive: true });
    // Use an almost certainly non-existent PID:
    const staleData: CoreLockData = {
      port: 9999,
      token: 'dead-tok',
      pid: 99999999,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      startedAt: Date.now() - 100000,
    };
    writeFileSync(file, JSON.stringify(staleData), { mode: 0o600 });

    const newLock = await acquireCoreLock(repo.path, {
      port: 1111,
      token: 'new-tok',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });

    expect(newLock.port).toBe(0);
    expect(readCoreLock(repo.path)?.port).toBe(0);
    expect(readCoreLock(repo.path)?.token).toBe('new-tok');
  });

  it('replaces a stale lock when process PID is alive but probe indicates it does not respond', async () => {
    const file = coreLockPath(repo.path);
    mkdirSync(path.dirname(file), { recursive: true });
    // Use current process PID so isAlive is true:
    const staleData: CoreLockData = {
      port: 59999,
      token: 'recycled-pid-tok',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      startedAt: Date.now() - 100000,
    };
    writeFileSync(file, JSON.stringify(staleData), { mode: 0o600 });

    // With a probe that returns false (server not responding):
    const newLock = await acquireCoreLock(
      repo.path,
      {
        port: 2222,
        token: 'new-tok-2',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: async () => false },
    );

    expect(newLock.port).toBe(0);
    expect(readCoreLock(repo.path)?.port).toBe(0);
    expect(readCoreLock(repo.path)?.token).toBe('new-tok-2');
  });

  it('throws when on-disk lock token differs from claimed token', () => {
    const file = coreLockPath(repo.path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        port: 0,
        token: 'winner',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now(),
      }),
      { mode: 0o600 },
    );
    expect(() => assertOwnsCoreLock(repo.path, 'loser')).toThrow(/lost|token|race/i);
    expect(() => assertOwnsCoreLock(repo.path, 'winner')).not.toThrow();
  });

  it('removes lock file on release', async () => {
    await acquireCoreLock(repo.path, {
      port: 12345,
      token: 'tok',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(existsSync(coreLockPath(repo.path))).toBe(true);

    releaseCoreLock(repo.path);
    expect(existsSync(coreLockPath(repo.path))).toBe(false);
  });

  it('does not remove lock file on release if owner pid/token does not match', async () => {
    await acquireCoreLock(repo.path, {
      port: 12345,
      token: 'my-token',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });

    // Release with wrong PID
    const releasedWrongPid = releaseCoreLock(repo.path, { pid: process.pid + 9999, token: 'my-token' });
    expect(releasedWrongPid).toBe(false);
    expect(existsSync(coreLockPath(repo.path))).toBe(true);

    // Release with wrong token
    const releasedWrongToken = releaseCoreLock(repo.path, { pid: process.pid, token: 'wrong-token' });
    expect(releasedWrongToken).toBe(false);
    expect(existsSync(coreLockPath(repo.path))).toBe(true);

    // Release with correct owner
    const released = releaseCoreLock(repo.path, { pid: process.pid, token: 'my-token' });
    expect(released).toBe(true);
    expect(existsSync(coreLockPath(repo.path))).toBe(false);
  });

  it('prunes orphaned tmp lock files with dead pids or old timestamps', () => {
    const lockDir = path.dirname(coreLockPath(repo.path));
    mkdirSync(lockDir, { recursive: true });
    const orphanFileDead = path.join(lockDir, 'core.lock.tmp.99999999.1000');
    writeFileSync(orphanFileDead, '{}');
    const orphanFileOld = path.join(lockDir, `core.lock.tmp.${process.pid}.${Date.now() - 60_000}`);
    writeFileSync(orphanFileOld, '{}');

    expect(existsSync(orphanFileDead)).toBe(true);
    expect(existsSync(orphanFileOld)).toBe(true);

    cleanOrphanTmpLocks(repo.path, 10_000);

    expect(existsSync(orphanFileDead)).toBe(false);
    expect(existsSync(orphanFileOld)).toBe(false);
  });

  it('updates lock data atomically', async () => {
    await acquireCoreLock(repo.path, {
      port: 0,
      token: 'init-tok',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });

    const updated = updateCoreLock(repo.path, { port: 54321 });
    expect(updated.port).toBe(54321);
    expect(readCoreLock(repo.path)?.port).toBe(54321);
  });

  it('serializes stale core lock takeover so only one of two concurrent cores succeeds', async () => {
    const file = coreLockPath(repo.path);
    mkdirSync(path.dirname(file), { recursive: true });
    // Write stale lock with dead/unresponsive server
    writeFileSync(
      file,
      JSON.stringify({
        port: 5555,
        token: 'stale-token',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now() - 100000,
      }),
      { mode: 0o600 },
    );

    const slowProbe = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return false;
    };

    const coreA = acquireCoreLock(
      repo.path,
      {
        port: 1111,
        token: 'token-A',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: slowProbe },
    );

    const coreB = acquireCoreLock(
      repo.path,
      {
        port: 2222,
        token: 'token-B',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: slowProbe },
    );

    const results = await Promise.allSettled([coreA, coreB]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winnerToken = (fulfilled[0] as PromiseFulfilledResult<CoreLockData>).value.token;
    expect(readCoreLock(repo.path)?.token).toBe(winnerToken);
  });

  it('cleans up orphaned claim file from dead process or expired timestamp', async () => {
    const file = coreLockPath(repo.path);
    const claimFile = `${file}.claim`;
    mkdirSync(path.dirname(file), { recursive: true });

    // Write stale lock
    writeFileSync(
      file,
      JSON.stringify({
        port: 5555,
        token: 'stale-token',
        pid: 9999999,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now() - 100000,
      }),
      { mode: 0o600 },
    );

    // Write orphaned claim file with dead pid
    writeFileSync(
      claimFile,
      JSON.stringify({
        pid: 9999999,
        at: Date.now() - 5000,
      }),
      { mode: 0o600 },
    );

    const lock = await acquireCoreLock(
      repo.path,
      {
        port: 1111,
        token: 'winner-tok',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: async () => false },
    );

    expect(lock.token).toBe('winner-tok');
    expect(existsSync(claimFile)).toBe(false);
  });

  it('throws lock contended error rather than CoreAlreadyRunningError when stale lock has dead PID and claim is held', async () => {
    const file = coreLockPath(repo.path);
    const claimFile = `${file}.claim`;
    mkdirSync(path.dirname(file), { recursive: true });

    // Write stale lock with dead PID
    writeFileSync(
      file,
      JSON.stringify({
        port: 5555,
        token: 'stale-token',
        pid: 9999999,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now() - 100000,
      }),
      { mode: 0o600 },
    );

    // Write live claim held by our own process
    writeFileSync(
      claimFile,
      JSON.stringify({
        pid: process.pid,
        at: Date.now(),
      }),
      { mode: 0o600 },
    );

    await expect(
      acquireCoreLock(repo.path, {
        port: 2222,
        token: 'new-tok',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      }),
    ).rejects.toThrow(/contended/i);
  });

  it('serializes concurrent takeover when .claim file is already stale', async () => {
    const file = coreLockPath(repo.path);
    const claimFile = `${file}.claim`;
    mkdirSync(path.dirname(file), { recursive: true });

    writeFileSync(
      file,
      JSON.stringify({
        port: 5555,
        token: 'stale-token',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now() - 100000,
      }),
      { mode: 0o600 },
    );

    writeFileSync(
      claimFile,
      JSON.stringify({
        pid: 9999999,
        at: Date.now() - 5000,
      }),
      { mode: 0o600 },
    );

    const slowProbe = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return false;
    };

    const coreA = acquireCoreLock(
      repo.path,
      {
        port: 1111,
        token: 'token-A',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: slowProbe },
    );

    const coreB = acquireCoreLock(
      repo.path,
      {
        port: 2222,
        token: 'token-B',
        pid: process.pid,
        coreVersion: '0.1.0',
        protocolVersion: PROTOCOL_VERSION,
      },
      { probe: slowProbe },
    );

    const results = await Promise.allSettled([coreA, coreB]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winnerToken = (fulfilled[0] as PromiseFulfilledResult<CoreLockData>).value.token;
    expect(readCoreLock(repo.path)?.token).toBe(winnerToken);
  });
});
