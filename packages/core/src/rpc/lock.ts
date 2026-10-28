import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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

  const fullData: CoreLockData = {
    ...data,
    startedAt: data.startedAt ?? Date.now(),
  };
  const json = JSON.stringify(fullData, null, 2) + '\n';

  try {
    writeFileSync(lockFile, json, { flag: 'wx', mode: 0o600 });
    return fullData;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
  }

  // File exists: inspect
  const existing = readCoreLock(repoPath);
  if (existing) {
    const alive = isAlive(existing.pid);
    if (alive) {
      if (options.probe) {
        const responsive = await options.probe(existing).catch(() => false);
        if (responsive) {
          throw new CoreAlreadyRunningError(existing);
        }
      } else {
        throw new CoreAlreadyRunningError(existing);
      }
    }
  }

  // Stale lock: replace
  try {
    unlinkSync(lockFile);
  } catch {
    // Ignore unlink error
  }
  writeFileSync(lockFile, json, { mode: 0o600 });
  return fullData;
}

export function releaseCoreLock(repoPath: string): void {
  const file = coreLockPath(repoPath);
  try {
    if (existsSync(file)) {
      rmSync(file, { force: true });
    }
  } catch {
    // Best-effort
  }
}
