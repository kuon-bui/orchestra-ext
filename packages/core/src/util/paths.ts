import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function orchestraHome(): string {
  return process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra');
}

/** Canonical spelling of a repo path: realpath, forward slashes, lower-case drive letter. */
export function normalizeRepoPath(repoPath: string): string {
  const absolute = path.resolve(repoPath);
  let real: string;
  try {
    real = realpathSync.native(absolute);
  } catch {
    // A path that does not exist yet still needs a stable hash.
    real = absolute;
  }
  let normalized = real.replaceAll('\\', '/');
  if (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
}

// 16 hex chars (64 bits) keep worktree paths short enough for git on Windows; see docs/decisions.md.
export function repoHash(repoPath: string): string {
  return createHash('sha256').update(normalizeRepoPath(repoPath)).digest('hex').slice(0, 16);
}

export function repoDataDir(repoPath: string): string {
  const dir = path.join(orchestraHome(), 'repos', repoHash(repoPath));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
