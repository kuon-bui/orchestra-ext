import { createHash } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import type { ReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { orchestraHome } from '../util/paths.ts';
import { isSeaBinary } from '../util/sea.ts';
import { which } from '../util/which.ts';
import type { InstallStatus, PrepareContext, PreparedEnv } from './types.ts';

/**
 * The Claude Code native binary that `claude-agent-acp` (through `@anthropic-ai/claude-agent-sdk`)
 * runs. The SDK ships it as an optional per-platform package, which the single executable does not
 * carry (285 MB), so the core finds one and hands it to the adapter as `CLAUDE_CODE_EXECUTABLE`.
 */

export type ClaudeSdkPackage = { version: string; tarballUrl: string; integrity: string };
/** Keyed by platform suffix of `@anthropic-ai/claude-agent-sdk-<key>`: `win32-x64`, `linux-x64-musl`, … */
export type ClaudeSdkPackages = Record<string, ClaudeSdkPackage>;

export const CLAUDE_DOWNLOAD_HINT =
  'Install Claude Code (`claude` on PATH), set CLAUDE_CODE_EXECUTABLE, or allow the one-time download of the Claude Code binary';

/** Health detail while nothing is found and the download has not started (P2.18: probes never download). */
export const CLAUDE_PENDING_DOWNLOAD = 'Claude Code will be downloaded on first use (~100 MB)';

/**
 * How to sign in when the binary is not a `claude` command on PATH (a VS Code extension copy, the cache or the
 * download): there is no `claude` to run.
 */
export const CLAUDE_SIGN_IN_HINT =
  'Sign in to Claude Code (for example with the Claude Code extension for VS Code), or set CLAUDE_CODE_EXECUTABLE to a signed-in Claude Code binary';

const SDK = '@anthropic-ai/claude-agent-sdk';
const REGISTRY = 'https://registry.npmjs.org/';

declare const __ORCHESTRA_CLAUDE_SDK_PACKAGES__: ClaudeSdkPackages | undefined;

/**
 * The per-platform packages pinned by `pnpm-lock.yaml` for the one locked version of the SDK, with the
 * lockfile's own integrity (the registry's metadata is never trusted for the hash).
 */
export function readClaudeSdkPackages(lockText: string): ClaudeSdkPackages {
  const text = lockText.replaceAll('\r\n', '\n');
  const versions = new Set(
    [...text.matchAll(/^ {2}'@anthropic-ai\/claude-agent-sdk@([^'(]+)':\n {4}resolution:/gm)].map(
      (m) => m[1],
    ),
  );
  if (versions.size !== 1) {
    throw new Error(`expected one locked ${SDK} version in pnpm-lock.yaml, found ${versions.size}`);
  }
  const [version] = [...versions] as [string];
  const packages: ClaudeSdkPackages = {};
  const re =
    /^ {2}'@anthropic-ai\/claude-agent-sdk-([a-z0-9-]+)@([^']+)':\n {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)/gm;
  for (const [, key, v, integrity] of text.matchAll(re)) {
    if (v !== version || key === undefined || integrity === undefined) continue;
    packages[key] = {
      version,
      tarballUrl: `${REGISTRY}${SDK}-${key}/-/claude-agent-sdk-${key}-${version}.tgz`,
      integrity,
    };
  }
  return packages;
}

let lockedPackages: ClaudeSdkPackages | null | undefined;

/** Embedded by `scripts/build-sea.mjs`; from source, read from the repository's lockfile. */
export function claudeSdkPackages(): ClaudeSdkPackages | undefined {
  if (typeof __ORCHESTRA_CLAUDE_SDK_PACKAGES__ !== 'undefined') return __ORCHESTRA_CLAUDE_SDK_PACKAGES__;
  if (lockedPackages === undefined) {
    try {
      lockedPackages = readClaudeSdkPackages(
        readFileSync(new URL('../../../../pnpm-lock.yaml', import.meta.url), 'utf8'),
      );
    } catch {
      lockedPackages = null;
    }
  }
  return lockedPackages ?? undefined;
}

/** Like `claudeCliPath()` of claude-agent-acp: Linux picks the musl variant when Node runs on musl. */
export function claudePlatformKey(platform: NodeJS.Platform, arch: string, isMusl: () => boolean): string {
  return platform === 'linux' ? `linux-${arch}${isMusl() ? '-musl' : ''}` : `${platform}-${arch}`;
}

function defaultIsMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

const binaryName = (platform: NodeJS.Platform): string => (platform === 'win32' ? 'claude.exe' : 'claude');

/** `<home>/adapters/claude-agent-sdk-<key>-<version>/claude(.exe)`. */
export function claudeCachePath(
  home: string,
  key: string,
  version: string,
  platform: NodeJS.Platform,
): string {
  return path.join(home, 'adapters', `claude-agent-sdk-${key}-${version}`, binaryName(platform));
}

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** A download of one target: running (with its last published percent) or failed. */
export type DownloadState = { state: 'downloading'; percent: number } | { state: 'failed'; error: string };

export type ClaudeResolveDeps = {
  /** Process env: PATH, PATHEXT and an already set CLAUDE_CODE_EXECUTABLE. */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  homeDir: string;
  orchestraHome: string;
  /** Only the single executable downloads (from source the adapter finds the SDK's own package). */
  isSea: boolean;
  packages?: ClaudeSdkPackages;
  isMusl?: () => boolean;
  download?: (pkg: ClaudeSdkPackage, target: string, onStatus?: (status: InstallStatus) => void) => Promise<string>;
  /** The download of `target` in this process, if one is running or failed. */
  downloadStatus?: (target: string) => DownloadState | undefined;
  log?: (message: string) => void;
};

export type ClaudeSource = 'path' | 'vscode' | 'cache' | 'download';

export type ClaudeExecutable = {
  path?: string;
  source?: ClaudeSource;
  /** Nothing found, but the pinned package can be downloaded (inside the single executable only). */
  pending?: { pkg: ClaudeSdkPackage; target: string };
  /** Why nothing can be found or downloaded. */
  error?: string;
};

/** How a source is named in the log line (`env` is an explicit CLAUDE_CODE_EXECUTABLE). */
const SOURCE_LABEL: Record<ClaudeSource | 'env', string> = {
  env: 'env',
  path: 'PATH',
  vscode: 'vscode-ext',
  cache: 'cache',
  download: 'download',
};

const PLATFORM_SUFFIX = /-(win32|linux|darwin|alpine)-([a-z0-9]+)$/;

/** `anthropic.claude-code-2.1.3[-win32-x64]` → [2, 1, 3] when the suffix (if any) is this platform. */
function vscodeVersion(folder: string, platform: NodeJS.Platform, arch: string): number[] | undefined {
  const prefix = 'anthropic.claude-code-';
  if (!folder.startsWith(prefix)) return undefined;
  let rest = folder.slice(prefix.length);
  const suffix = PLATFORM_SUFFIX.exec(rest);
  if (suffix) {
    if (suffix[1] !== platform || suffix[2] !== arch) return undefined;
    rest = rest.slice(0, suffix.index);
  }
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(rest);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/**
 * Extension folders of the VS Code family that install the Claude Code extension: VS Code, and Antigravity (whose
 * folder is `~/.antigravity-ide` on current installs and `~/.antigravity` on others). Missing ones are skipped.
 */
const EXTENSION_ROOTS = ['.vscode', '.antigravity-ide', '.antigravity'];

function newestVscodeCopy(deps: ClaudeResolveDeps): string | undefined {
  const found: Array<{ version: number[]; file: string }> = [];
  for (const root of EXTENSION_ROOTS) {
    const dir = path.join(deps.homeDir, root, 'extensions');
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const version = vscodeVersion(name, deps.platform, deps.arch);
      const file = path.join(dir, name, 'resources', 'native-binary', binaryName(deps.platform));
      if (version !== undefined && isFile(file)) found.push({ version, file });
    }
  }
  found.sort((a, b) => {
    for (let i = 0; i < 3; i++) {
      const d = (b.version[i] ?? 0) - (a.version[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  });
  return found[0]?.file;
}

/**
 * 1. `claude` on PATH; 2. the newest Claude Code extension copy (VS Code, Antigravity); 3. the cached download of
 * the pinned package. Never downloads: inside the single executable, `pending` names the download a launch makes.
 */
export async function resolveClaudeExecutable(deps: ClaudeResolveDeps): Promise<ClaudeExecutable> {
  // Windows: only a real executable, never a `claude.cmd` shim (it cannot be spawned without a shell).
  const onPath = which(binaryName(deps.platform) === 'claude.exe' ? 'claude.exe' : 'claude', {
    env: deps.env,
    platform: deps.platform,
  });
  if (onPath !== undefined) return { path: onPath, source: 'path' };

  const vscode = newestVscodeCopy(deps);
  if (vscode !== undefined) return { path: vscode, source: 'vscode' };

  const key = claudePlatformKey(deps.platform, deps.arch, deps.isMusl ?? defaultIsMusl);
  const pkg = deps.packages?.[key];
  const target = pkg ? claudeCachePath(deps.orchestraHome, key, pkg.version, deps.platform) : undefined;
  if (target !== undefined && isFile(target)) return { path: target, source: 'cache' };

  if (!deps.isSea || deps.download === undefined) return {};
  if (pkg === undefined || target === undefined) {
    return { error: `no pinned ${SDK}-${key} package to download for this platform` };
  }
  return { pending: { pkg, target } };
}

const logChoice = (log: ((m: string) => void) | undefined, file: string, source: ClaudeSource | 'env'): void =>
  log?.(`Claude Code executable: ${file} (source: ${SOURCE_LABEL[source]})`);

/** The health detail of a download that is not done: pending, running (with its percent) or failed. */
function downloadDetail(state: DownloadState | undefined): string {
  if (state?.state === 'downloading') return `Downloading Claude Code… ${state.percent}%`;
  if (state?.state === 'failed') return `Claude Code download failed: ${state.error}`;
  return CLAUDE_PENDING_DOWNLOAD;
}

/**
 * Env for a `claude-agent-acp` launch. An explicit `CLAUDE_CODE_EXECUTABLE` (agent env or process env) always wins.
 * When nothing is found and nothing can be downloaded (from source), nothing is set and the adapter falls back to
 * the SDK's own optional package.
 *
 * When the single executable has to download the binary (controller ruling, P2.18):
 * - `probe` (health: agents.list, the scheduler) never starts it: not ready, "will be downloaded on first use";
 * - `check` (an explicit check of this agent) starts it in the background and answers at once with its progress;
 * - `launch` (startSession for a run) starts or joins it and waits: that run starts late, no RPC waits.
 * A problem that a launch would fix is `deferred`, so the agent stays selectable for runs.
 */
export async function prepareClaudeEnv(
  agentEnv: Record<string, string>,
  deps: ClaudeResolveDeps,
  ctx: PrepareContext = { mode: 'probe' },
): Promise<PreparedEnv> {
  const log = ctx.log ?? deps.log;
  const explicit = agentEnv['CLAUDE_CODE_EXECUTABLE'] || deps.env['CLAUDE_CODE_EXECUTABLE'];
  if (explicit) {
    logChoice(log, explicit, 'env');
    return {};
  }
  const found = await resolveClaudeExecutable(deps);
  if (found.path !== undefined && found.source !== undefined) {
    logChoice(log, found.path, found.source);
    return {
      env: { CLAUDE_CODE_EXECUTABLE: found.path },
      ...(found.source === 'path' ? {} : { hint: CLAUDE_SIGN_IN_HINT }),
    };
  }
  if (found.error !== undefined) {
    return { problem: { detail: `Claude Code binary not found: ${found.error}`, hint: CLAUDE_DOWNLOAD_HINT } };
  }
  if (found.pending === undefined || deps.download === undefined) return {};

  const { pkg, target } = found.pending;
  if (ctx.mode === 'launch') {
    try {
      const file = await deps.download(pkg, target, ctx.onInstallStatus);
      logChoice(log, file, 'download');
      return { env: { CLAUDE_CODE_EXECUTABLE: file }, hint: CLAUDE_SIGN_IN_HINT };
    } catch (e) {
      return {
        problem: {
          detail: `Claude Code binary not found, and its one-time download failed: ${(e as Error).message}`,
          hint: CLAUDE_DOWNLOAD_HINT,
        },
      };
    }
  }
  if (ctx.mode === 'check') {
    // In the background: the check answers now, progress follows as agent.health_changed.
    void deps.download(pkg, target, ctx.onInstallStatus).catch(() => {});
  }
  return { problem: { detail: downloadDetail(deps.downloadStatus?.(target)), hint: CLAUDE_DOWNLOAD_HINT, deferred: true } };
}

const stderrLog = (message: string): void => {
  process.stderr.write(`orchestra: ${message}\n`);
};

let sharedDownloader: ClaudeBinaryDownloader | undefined;

/** The real environment: this process, this machine, the shared downloader (one per core process). */
export function defaultClaudeDeps(log: (message: string) => void = stderrLog): ClaudeResolveDeps {
  sharedDownloader ??= new ClaudeBinaryDownloader();
  const downloader = sharedDownloader;
  return {
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    homeDir: os.homedir(),
    orchestraHome: orchestraHome(),
    isSea: isSeaBinary(),
    packages: claudeSdkPackages(),
    isMusl: defaultIsMusl,
    download: (pkg, target, onStatus) => downloader.ensure(pkg, target, log, onStatus),
    downloadStatus: (target) => downloader.status(target),
    log,
  };
}

// --- download -------------------------------------------------------------------------------------

export type DownloaderOptions = {
  fetch?: typeof globalThis.fetch;
  log?: (message: string) => void;
  /** Abort when no byte arrived for this long. Default 60 s. */
  stallMs?: number;
};

const MB = 1024 * 1024;
const mb = (bytes: number): string => (bytes / MB).toFixed(1);
/** Progress is published at most once per this many percent. */
const PROGRESS_STEP = 5;
/** `.download-*` work folders with no activity for this long are left over from a crashed core and are removed. */
const STALE_WORK_MS = 60 * 60 * 1000;

/**
 * The newest mtime of `dir` and of everything inside it. A folder's own mtime only changes when an entry is added or
 * removed, so a long download that keeps writing its tarball would look idle by it.
 */
function newestActivity(dir: string): number {
  let newest = statSync(dir).mtimeMs;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    try {
      newest = Math.max(newest, entry.isDirectory() ? newestActivity(full) : statSync(full).mtimeMs);
    } catch {
      // Removed meanwhile: it says nothing about activity.
    }
  }
  return newest;
}

/**
 * Removes `.download-*` folders with no activity for an hour (a core killed mid-download leaves them behind). Activity
 * is the newest mtime in the folder, so another core's download still writing is never removed.
 */
function sweepStaleDownloads(adapters: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(adapters);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith('.download-')) continue;
    const dir = path.join(adapters, name);
    try {
      if (now - newestActivity(dir) > STALE_WORK_MS) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // In use or already gone: left for a later sweep.
    }
  }
}

/**
 * Downloads a pinned `@anthropic-ai/claude-agent-sdk-<platform>` tarball once per target path,
 * verifies it against the lockfile integrity, and moves only the binary into place. Concurrent calls
 * for the same target share one download; an existing target is used without fetching.
 */
export class ClaudeBinaryDownloader {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly log: (message: string) => void;
  private readonly stallMs: number;
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly states = new Map<string, DownloadState>();
  private readonly listeners = new Map<string, Set<(status: InstallStatus) => void>>();

  constructor(options: DownloaderOptions = {}) {
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.log = options.log ?? stderrLog;
    this.stallMs = options.stallMs ?? 60_000;
  }

  /** The running or failed download of `target`; undefined when none ran or the last one succeeded. */
  status(target: string): DownloadState | undefined {
    return this.states.get(target);
  }

  ensure(
    pkg: ClaudeSdkPackage,
    target: string,
    log: (message: string) => void = this.log,
    onStatus?: (status: InstallStatus) => void,
  ): Promise<string> {
    if (isFile(target)) return Promise.resolve(target);
    if (onStatus) {
      const set = this.listeners.get(target) ?? new Set();
      set.add(onStatus);
      this.listeners.set(target, set);
    }
    const running = this.inFlight.get(target);
    if (running) return running;
    const run = this.download(pkg, target, log)
      .then(
        (file) => {
          this.states.delete(target);
          this.emit(target, { state: 'done' });
          return file;
        },
        (e: unknown) => {
          const error = (e as Error).message;
          this.states.set(target, { state: 'failed', error });
          this.emit(target, { state: 'failed', detail: `Claude Code download failed: ${error}`, hint: CLAUDE_DOWNLOAD_HINT });
          throw e;
        },
      )
      .finally(() => {
        this.inFlight.delete(target);
        this.listeners.delete(target);
      });
    this.inFlight.set(target, run);
    return run;
  }

  private emit(target: string, status: InstallStatus): void {
    for (const l of this.listeners.get(target) ?? []) {
      try {
        l(status);
      } catch {
        // A listener problem never breaks the download.
      }
    }
  }

  private progress(target: string, percent: number): void {
    this.states.set(target, { state: 'downloading', percent });
    this.emit(target, { state: 'progress', detail: `Downloading Claude Code… ${percent}%` });
  }

  private async download(
    pkg: ClaudeSdkPackage,
    target: string,
    log: (message: string) => void,
  ): Promise<string> {
    if (!pkg.integrity.startsWith('sha512-')) throw new Error(`unsupported integrity for ${pkg.tarballUrl}`);
    const adapters = path.dirname(path.dirname(target));
    mkdirSync(adapters, { recursive: true });
    sweepStaleDownloads(adapters, Date.now());
    const work = mkdtempSync(path.join(adapters, '.download-'));
    this.progress(target, 0);
    // No byte for `stallMs` (from the request on): abort, rather than hang a run's start forever.
    const controller = new AbortController();
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        controller.abort();
      }, this.stallMs);
    };
    let tarStream: ReadStream | undefined;
    try {
      log(
        `Claude Code binary not found (not on PATH, no VS Code or Antigravity extension copy, not cached): ` +
          `downloading ${pkg.tarballUrl} once (~100 MB)`,
      );
      armStall();
      const tgz = path.join(work, 'package.tgz');
      const hash = createHash('sha512');
      try {
        const res = await this.fetchFn(pkg.tarballUrl, { signal: controller.signal });
        if (!res.ok || res.body === null)
          throw new Error(`download of ${pkg.tarballUrl} failed: HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length')) || 0;
        let received = 0;
        let reported = 0;
        const meter = new Transform({
          transform: (chunk: Buffer, _encoding, callback) => {
            armStall();
            hash.update(chunk);
            received += chunk.length;
            // At most one report per 5 % (per 16 MB without a length).
            const step = total > 0 ? Math.floor((received / total) * (100 / PROGRESS_STEP)) : Math.floor(received / (16 * MB));
            if (step > reported) {
              reported = step;
              if (total > 0) {
                const percent = Math.min(100, step * PROGRESS_STEP);
                this.progress(target, percent);
                log(`downloading Claude Code binary: ${percent}% (${mb(received)} of ${mb(total)} MB)`);
              } else {
                log(`downloading Claude Code binary: ${mb(received)} MB`);
              }
            }
            callback(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
          meter,
          createWriteStream(tgz),
          { signal: controller.signal },
        );
      } catch (e) {
        if (stalled) throw new Error(`Claude Code download stalled: no data for ${Math.round(this.stallMs / 1000)} s`);
        throw e;
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }
      const actual = `sha512-${hash.digest('base64')}`;
      if (actual !== pkg.integrity) {
        throw new Error(`integrity mismatch for ${pkg.tarballUrl}: expected ${pkg.integrity}, got ${actual}`);
      }

      const name = path.basename(target);
      const extracted = path.join(work, name);
      const gunzip = createGunzip();
      tarStream = createReadStream(tgz);
      tarStream.on('error', (e) => gunzip.destroy(e)).pipe(gunzip);
      if (!(await extractTarEntry(gunzip, name, extracted))) {
        throw new Error(`${name} not found in ${pkg.tarballUrl}`);
      }
      if (process.platform !== 'win32') chmodSync(extracted, 0o755);
      mkdirSync(path.dirname(target), { recursive: true });
      try {
        renameSync(extracted, target);
      } catch (e) {
        // Another core process won the race (and may be running it).
        if (!isFile(target)) throw e;
      }
      log(`Claude Code binary ready: ${target}`);
      return target;
    } finally {
      // The tarball may still be open (an early return of the tar reader): close it before removing the folder.
      tarStream?.destroy();
      rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

/** Reads a byte stream in exact-size pieces. */
class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private readonly it: AsyncIterator<Buffer>;
  private done = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.it.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    this.buf = this.buf.length === 0 ? next.value : Buffer.concat([this.buf, next.value]);
    return true;
  }

  /** Exactly `n` bytes, or undefined at the end of the stream. */
  async exact(n: number): Promise<Buffer | undefined> {
    while (this.buf.length < n) if (!(await this.fill())) return undefined;
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async *chunks(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0 && !(await this.fill())) throw new Error('truncated tar archive');
      const take = Math.min(left, this.buf.length);
      yield this.buf.subarray(0, take);
      this.buf = this.buf.subarray(take);
      left -= take;
    }
  }

  async close(): Promise<void> {
    await this.it.return?.();
  }
}

const cstring = (b: Buffer, start: number, length: number): string => {
  const field = b.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
};

function tarSize(header: Buffer): number {
  const field = header.subarray(124, 136);
  if ((field[0] ?? 0) & 0x80) {
    // GNU base-256 for sizes beyond 8 GiB.
    let size = 0;
    for (let i = 1; i < field.length; i++) size = size * 256 + (field[i] ?? 0);
    return size;
  }
  const text = field.toString('ascii').replace(/[\0 ]+/g, '');
  return text === '' ? 0 : parseInt(text, 8);
}

function paxRecords(data: Buffer): Record<string, string> {
  // Records are "<length> <key>=<value>\n", the length counting bytes of the whole record.
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = space < 0 ? NaN : parseInt(data.subarray(offset, space).toString('ascii'), 10);
    if (!(length > 0)) break;
    const record = data
      .subarray(space + 1, offset + length)
      .toString('utf8')
      .replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

/**
 * Streams a tar archive and writes the regular file named `<top folder>/<name>` (npm tarballs use
 * `package/`) to `dest`. Returns false when there is no such entry. Handles ustar prefixes, pax and GNU
 * long names; everything else is skipped.
 */
async function extractTarEntry(source: AsyncIterable<Buffer>, name: string, dest: string): Promise<boolean> {
  const reader = new ByteReader(source);
  try {
    let longName: string | undefined;
    let paxPath: string | undefined;
    let paxSize: number | undefined;
    for (;;) {
      const header = await reader.exact(512);
      if (header === undefined || header.every((b) => b === 0)) return false;
      const type = String.fromCharCode(header[156] ?? 0);
      const size = paxSize ?? tarSize(header);
      const padding = (512 - (size % 512)) % 512;
      if (type === 'x' || type === 'L') {
        const data = await reader.exact(size + padding);
        if (data === undefined) throw new Error('truncated tar archive');
        if (type === 'L') longName = cstring(data, 0, size);
        else {
          const records = paxRecords(data.subarray(0, size));
          paxPath = records['path'];
          paxSize = records['size'] !== undefined ? Number(records['size']) : undefined;
        }
        continue;
      }
      const prefix = cstring(header, 345, 155);
      const plain = cstring(header, 0, 100);
      const entry = paxPath ?? longName ?? (prefix ? `${prefix}/${plain}` : plain);
      longName = paxPath = paxSize = undefined;
      const regular = type === '0' || type === '\0' || type === '7';
      if (regular && entry.split('/').slice(1).join('/') === name) {
        await pipeline(Readable.from(reader.chunks(size)), createWriteStream(dest));
        return true;
      }
      for await (const chunk of reader.chunks(size + padding)) void chunk;
    }
  } finally {
    await reader.close();
  }
}
