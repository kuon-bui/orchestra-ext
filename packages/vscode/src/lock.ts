import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type CoreLockData = {
  port: number;
  token: string;
  pid: number;
  coreVersion: string;
  protocolVersion: number;
  startedAt: number;
};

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
