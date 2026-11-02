import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { isAlive } from '../util/process-tree.ts';

export const CORE_LOCK_FILENAME = path.join('.orchestra', 'core.lock');

export type CoreLockData = {
  port: number;
  token: string;
  pid: number;
  coreVersion: string;
  protocolVersion: number;
  startedAt: number;
};

export class CoreAlreadyRunningError extends Error {
  readonly lock: CoreLockData;
  constructor(lock: CoreLockData) {
    super(`Another Orchestra core is running (PID ${lock.pid}, port ${lock.port})`);
    this.name = 'CoreAlreadyRunningError';
    this.lock = lock;
  }
}

export function coreLockPath(repoPath: string): string {
  return path.join(repoPath, '.orchestra', 'core.lock');
}

export function coreLockClaimPath(repoPath: string): string {
  return `${coreLockPath(repoPath)}.claim`;
}

interface LockClaim {
  pid: number;
  at: number;
}

function tryAcquireClaim(claimFile: string): boolean {
  const claimData: LockClaim = { pid: process.pid, at: Date.now() };
  try {
    writeFileSync(claimFile, JSON.stringify(claimData) + '\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
  }

  // Claim file exists. Check if it is orphaned (PID dead or older than 10s).
  try {
    const raw = readFileSync(claimFile, 'utf8');
    const existingClaim = JSON.parse(raw) as LockClaim;
    const isStale =
      typeof existingClaim?.pid !== 'number' ||
      !isAlive(existingClaim.pid) ||
      (typeof existingClaim.at === 'number' && Date.now() - existingClaim.at > 10_000);
    if (isStale) {
      try {
        rmSync(claimFile, { force: true });
      } catch {
        // ignore
      }
      try {
        writeFileSync(claimFile, JSON.stringify(claimData) + '\n', { flag: 'wx', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        writeFileSync(claimFile, JSON.stringify(claimData) + '\n', { flag: 'wx', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    }
    if (err instanceof SyntaxError) {
      try {
        rmSync(claimFile, { force: true });
        writeFileSync(claimFile, JSON.stringify(claimData) + '\n', { flag: 'wx', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function readCoreLock(repoPath: string): CoreLockData | undefined {
  const file = coreLockPath(repoPath);
  if (!existsSync(file)) return undefined;
  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CoreLockData>;
    if (
      typeof parsed.port === 'number' &&
      typeof parsed.token === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.protocolVersion === 'number'
    ) {
      return parsed as CoreLockData;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function ensureCoreLockExcluded(repoPath: string): void {
  const excludeFile = path.join(repoPath, '.git', 'info', 'exclude');
  const excludeLine = '.orchestra/core.lock';
  try {
    if (existsSync(path.join(repoPath, '.git'))) {
      mkdirSync(path.dirname(excludeFile), { recursive: true });
      const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
      const lines = current.split(/\r?\n/);
      if (!lines.includes(excludeLine)) {
        const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
        appendFileSync(excludeFile, `${prefix}${excludeLine}\n`);
      }
    }
  } catch {
    // Non-fatal if git dir is not writable
  }
}

export function probeCoreServer(lock: CoreLockData, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${lock.port}/rpc`);
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(false);
    }, timeoutMs);

    ws.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });

    ws.once('open', () => {
      const id = 1;
      const onMessage = (data: Buffer | string) => {
        try {
          const raw =
            typeof data === 'string'
              ? data
              : Buffer.isBuffer(data)
                ? data.toString('utf8')
                : Buffer.from(data as ArrayBuffer).toString('utf8');
          const msg = JSON.parse(raw);
          if (msg.id === id) {
            clearTimeout(timer);
            ws.off('message', onMessage);
            ws.close();
            resolve(!msg.error);
          }
        } catch {
          clearTimeout(timer);
          ws.close();
          resolve(false);
        }
      };
      ws.on('message', onMessage);
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'hello',
          params: {
            token: lock.token,
            clientName: 'probe',
            clientVersion: '0.1.0',
            protocolVersion: PROTOCOL_VERSION,
            workspaceRoot: '',
          },
        }),
      );
    });
  });
}

export type AcquireLockOptions = {
  /** Optional probe function to check if an active core is responding on the given lock */
  probe?: (lock: CoreLockData) => Promise<boolean>;
};

export async function acquireCoreLock(
  repoPath: string,
  data: Omit<CoreLockData, 'startedAt'> & { startedAt?: number },
  options: AcquireLockOptions = {},
): Promise<CoreLockData> {
  const lockFile = coreLockPath(repoPath);
  mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  ensureCoreLockExcluded(repoPath);
  cleanOrphanTmpLocks(repoPath);

  const fullData: CoreLockData = {
    ...data,
    port: 0,
    startedAt: data.startedAt ?? Date.now(),
  };
  const json = JSON.stringify(fullData, null, 2) + '\n';

  try {
    writeFileSync(lockFile, json, { flag: 'wx', mode: 0o600 });
    assertOwnsCoreLock(repoPath, fullData.token);
    return fullData;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
  }

  // File exists: acquire claim mutex before inspecting or replacing stale lock
  const claimFile = coreLockClaimPath(repoPath);
  if (!tryAcquireClaim(claimFile)) {
    const current = readCoreLock(repoPath);
    if (current && isAlive(current.pid)) {
      throw new CoreAlreadyRunningError(current);
    }
    throw new Error('core lock acquisition contended: another process is taking over');
  }

  try {
    const existing = readCoreLock(repoPath);
    if (existing) {
      const alive = isAlive(existing.pid);
      if (alive) {
        if (existing.port === 0) {
          // A core with this PID is currently starting up: wait briefly for it to bind its port.
          let startingLock = existing;
          const startWait = Date.now();
          while (startingLock.port === 0 && Date.now() - startWait < 5000 && isAlive(startingLock.pid)) {
            await new Promise((r) => setTimeout(r, 100));
            const refreshed = readCoreLock(repoPath);
            if (refreshed) startingLock = refreshed;
          }
          if (isAlive(startingLock.pid)) {
            const prober = options.probe ?? probeCoreServer;
            const responsive = startingLock.port > 0 ? await prober(startingLock).catch(() => false) : true;
            if (responsive) {
              throw new CoreAlreadyRunningError(startingLock);
            }
          }
        } else {
          const prober = options.probe ?? probeCoreServer;
          const responsive = await prober(existing).catch(() => false);
          if (responsive) {
            throw new CoreAlreadyRunningError(existing);
          }
        }
      }
    }

    // Stale lock: replace atomically via temporary file and rename
    atomicWriteLock(lockFile, fullData);
    assertOwnsCoreLock(repoPath, fullData.token);
    return fullData;
  } finally {
    try {
      rmSync(claimFile, { force: true });
    } catch {
      // ignore
    }
  }
}

/** After write/rename: confirm we still own the lock (lost race → throw). */
export function assertOwnsCoreLock(repoPath: string, token: string): void {
  const onDisk = readCoreLock(repoPath);
  if (!onDisk || onDisk.token !== token) {
    throw new Error('lost core lock race: on-disk token mismatch');
  }
}

function atomicWriteLock(lockFile: string, data: CoreLockData): void {
  const tmpFile = `${lockFile}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try {
    renameSync(tmpFile, lockFile);
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function updateCoreLock(
  repoPath: string,
  update: Partial<CoreLockData>,
  owner?: { pid?: number; token?: string },
): CoreLockData {
  const lockFile = coreLockPath(repoPath);
  const existing = readCoreLock(repoPath);
  if (!existing) {
    throw new Error(`Cannot update core lock: ${lockFile} does not exist`);
  }
  if (owner?.pid !== undefined && existing.pid !== owner.pid) {
    throw new Error(`Cannot update core lock: lock owned by pid ${existing.pid}, not ${owner.pid}`);
  }
  if (owner?.token !== undefined && existing.token !== owner.token) {
    throw new Error('lost core lock: on-disk token mismatch');
  }
  const merged: CoreLockData = {
    ...existing,
    ...update,
  };
  atomicWriteLock(lockFile, merged);
  return merged;
}

export function cleanOrphanTmpLocks(repoPath: string, maxAgeMs = 30_000): void {
  const dir = path.dirname(coreLockPath(repoPath));
  if (!existsSync(dir)) return;
  try {
    const entries = readdirSync(dir);
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.startsWith('core.lock.tmp.')) continue;
      const parts = entry.split('.');
      const pidStr = parts[3];
      const timeStr = parts[4];
      const pid = pidStr ? parseInt(pidStr, 10) : NaN;
      const timestamp = timeStr ? parseInt(timeStr, 10) : NaN;
      const fullPath = path.join(dir, entry);

      const isDead = !isNaN(pid) && !isAlive(pid);
      const isOld = !isNaN(timestamp) && now - timestamp > maxAgeMs;

      if (isDead || isOld || (isNaN(pid) && isNaN(timestamp))) {
        try {
          rmSync(fullPath, { force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

export function releaseCoreLock(
  repoPath: string,
  owner?: { pid?: number; token?: string },
): boolean {
  const file = coreLockPath(repoPath);
  try {
    if (!existsSync(file)) return false;
    if (owner !== undefined) {
      const existing = readCoreLock(repoPath);
      if (
        !existing ||
        (owner.pid !== undefined && existing.pid !== owner.pid) ||
        (owner.token !== undefined && existing.token !== owner.token)
      ) {
        return false;
      }
    }
    rmSync(file, { force: true });
    cleanOrphanTmpLocks(repoPath);
    return true;
  } catch {
    return false;
  }
}
