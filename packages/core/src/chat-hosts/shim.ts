import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ShimStatus } from '@orchestra/protocol';

const DEFAULT_MAIN_PATH = fileURLToPath(new URL('../cli/main.ts', import.meta.url));
const VERSION_FILE = 'orchestra.version';
const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY']);

export type InstallShimOptions = {
  /** The running core: the single executable in a SEA, `node` from source. */
  execPath: string;
  version: string;
  isSea: boolean;
  /** Default: `shimDir(process.env, platform, os.homedir())`, resolved by the caller. */
  dir: string;
  platform?: NodeJS.Platform;
  /** Source entry point for the dev script shim. */
  mainPath?: string;
  /** Injected for tests (simulating a file locked by a running MCP server). */
  rename?: (from: string, to: string) => void;
};

/** `%LOCALAPPDATA%\Orchestra\bin` on Windows, `~/.orchestra/bin` elsewhere. */
export function shimDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, homedir: string): string {
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA'] || path.win32.join(homedir, 'AppData', 'Local');
    return path.win32.join(local, 'Orchestra', 'bin');
  }
  return path.posix.join(homedir, '.orchestra', 'bin');
}

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Whether `dir` is one of the PATH entries (case-insensitive on Windows, trailing separators ignored). */
export function isDirOnPath(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (d: string) => {
    const resolved = p.normalize(d.trim()).replace(/[\\/]+$/, '');
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = norm(dir);
  const entries = (envValue(env, 'PATH', platform) ?? '').split(p.delimiter).filter((e) => e.trim() !== '');
  return entries.some((e) => norm(e.replace(/^"(.*)"$/, '$1')) === target);
}

/** Path of the shim `installShim` would write. */
export function shimPath(o: Pick<InstallShimOptions, 'dir' | 'isSea' | 'platform'>): string {
  const win = (o.platform ?? process.platform) === 'win32';
  return path.join(
    o.dir,
    o.isSea ? (win ? 'orchestra.exe' : 'orchestra') : win ? 'orchestra.cmd' : 'orchestra',
  );
}

/** Compares x.y.z versions; a pre-release or build suffix is ignored. Unparsable parts count as 0. */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .trim()
      .split(/[-+]/)[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

function installedVersion(dir: string): string | undefined {
  const file = path.join(dir, VERSION_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;
}

function writeScript(target: string, o: InstallShimOptions, win: boolean): void {
  const main = o.mainPath ?? DEFAULT_MAIN_PATH;
  if (win) {
    writeFileSync(target, `@echo off\r\n"${o.execPath}" "${main}" %*\r\n`, 'utf8');
  } else {
    writeFileSync(target, `#!/bin/sh\nexec "${o.execPath}" "${main}" "$@"\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    chmodSync(target, 0o755);
  }
}

/**
 * Installs the `orchestra` command that chat hosts start as `orchestra mcp`. In a single executable it is a copy
 * of the core binary (temp file + rename) with a sibling `orchestra.version`; a newer shim is never replaced and
 * a shim in use is left for the next attempt (`locked`). From source it is a script running `node <main.ts>`,
 * which never replaces a binary shim of the same name.
 */
export function installShim(o: InstallShimOptions): { path: string; status: ShimStatus } {
  const win = (o.platform ?? process.platform) === 'win32';
  const target = shimPath(o);
  const existing = existsSync(target) ? installedVersion(o.dir) : undefined;

  if (!o.isSea) {
    // On POSIX the script and the binary share the name `orchestra`; only a binary has a version file.
    if (existing !== undefined && !win) return { path: target, status: 'newer-kept' };
    mkdirSync(o.dir, { recursive: true });
    writeScript(target, o, win);
    return { path: target, status: 'script' };
  }

  if (existing !== undefined) {
    const cmp = compareVersions(existing, o.version);
    if (cmp > 0) return { path: target, status: 'newer-kept' };
    if (cmp === 0) return { path: target, status: 'up-to-date' };
  }

  mkdirSync(o.dir, { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    copyFileSync(o.execPath, tmp);
    if (!win) chmodSync(tmp, 0o755);
    (o.rename ?? renameSync)(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    if (LOCKED_CODES.has((err as NodeJS.ErrnoException).code ?? ''))
      return { path: target, status: 'locked' };
    throw err;
  }
  writeFileSync(path.join(o.dir, VERSION_FILE), `${o.version}\n`, 'utf8');
  return { path: target, status: 'written' };
}

/**
 * At `serve` start: refreshes a shim that already exists and is older than this core. Never creates one (that
 * is `chatHosts.apply`'s job) and does nothing from source. Returns undefined when nothing was attempted.
 */
export function refreshExistingShim(o: InstallShimOptions): { path: string; status: ShimStatus } | undefined {
  if (!o.isSea || !existsSync(shimPath(o))) return undefined;
  return installShim(o);
}
