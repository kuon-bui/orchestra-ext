import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which } from '../util/which.ts';

export const AGY_HINT = 'Install Antigravity CLI and sign in: run `agy acp --login` (or open `agy` once)';

/**
 * agy's `plan` mode only steers it to plan first; the PermissionBroker still rejects writes of read-only
 * runs (decisions.md, P3.1). `auto` would approve commands without asking and is never used.
 */
export const AGY_SESSION_MODES = { read_only: 'plan', ask: 'default', allow_listed: 'default' } as const;

export type AgyResolveDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  isFile?: (p: string) => boolean;
};

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The Antigravity CLI to launch as `<agy> acp`: `agy` on PATH (on Windows only `agy.exe`, since batch
 * files are never run), else the installer's `~/.gemini/bin/agy(.exe)`, else the bare `agy`, so that the
 * health check reports it as not installed.
 */
export function resolveAgyCommand(deps: AgyResolveDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  const exe = platform === 'win32' ? 'agy.exe' : 'agy';
  const onPath = which(exe, { env: deps.env ?? process.env, platform });
  if (onPath !== undefined) return onPath;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const installed = p.join(deps.homedir ?? os.homedir(), '.gemini', 'bin', exe);
  if ((deps.isFile ?? isRegularFile)(installed)) return installed;
  return 'agy';
}
