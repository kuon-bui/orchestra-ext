import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which } from '../util/which.ts';

export const AGY_HINT = 'Install Antigravity CLI and sign in: run `agy acp --login` (or open `agy` once)';

/**
 * Read-only runs use `default` too: agy's `plan` mode injects `/plan` into the prompt, which confused it (G3
 * run 3), and the PermissionBroker already rejects writes of read-only runs (decisions.md, P3.1, P4.7).
 * `auto` would approve commands without asking and is never used.
 */
export const AGY_SESSION_MODES = { read_only: 'default', ask: 'default', allow_listed: 'default' } as const;

const SERVICE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /service has been disabled/i,
  /submit an appeal/i,
  /violation of (the )?terms of service/i,
];

/**
 * agy answers a turn with an account notice (for example "This service has been disabled in this account for
 * violation of Terms of Service") instead of doing the work, and still ends the turn normally (decisions.md,
 * P3 Task 13 run 1). Returns the notice's first non-empty line (at most 200 characters), or undefined when the
 * text is a real answer. A leading warning sign alone is not a match.
 */
export function detectAgyServiceMessage(text: string): string | undefined {
  const trimmed = text.trim();
  if (!SERVICE_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed))) return undefined;
  const line = trimmed.split(/\r?\n/).find((l) => l.trim() !== '');
  return line?.trim().slice(0, 200);
}

/**
 * Per built-in agent id: recognizes a turn that is only a service notice. Keyed by id, so a user agent named
 * `agy` that overrides the command keeps it.
 */
export const SERVICE_MESSAGE_DETECTORS: Readonly<Record<string, (text: string) => string | undefined>> = {
  agy: detectAgyServiceMessage,
};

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
