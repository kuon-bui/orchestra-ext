import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_DOWNLOAD_HINT,
  CLAUDE_PENDING_DOWNLOAD,
  CLAUDE_SIGN_IN_HINT,
  ClaudeBinaryDownloader,
  claudeCachePath,
  claudePlatformKey,
  prepareClaudeEnv,
  readClaudeSdkPackages,
  resolveClaudeExecutable,
} from './claude-executable.ts';
import type { ClaudeResolveDeps, ClaudeSdkPackage } from './claude-executable.ts';
import type { InstallStatus } from './types.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-claude-exe-')));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const isWin = process.platform === 'win32';
const exeName = isWin ? 'claude.exe' : 'claude';

function touchExe(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'binary', { mode: 0o755 });
  return file;
}

function deps(patch: Partial<ClaudeResolveDeps> = {}): ClaudeResolveDeps {
  return {
    env: { PATH: path.join(dir, 'empty-path'), PATHEXT: '.EXE' },
    platform: process.platform,
    arch: process.arch,
    homeDir: path.join(dir, 'home'),
    orchestraHome: path.join(dir, 'orchestra-home'),
    isSea: false,
    ...patch,
  };
}

describe('resolveClaudeExecutable', () => {
  it('finds `claude` on PATH first', async () => {
    const bin = touchExe(path.join(dir, 'bin', exeName));
    // A VS Code copy exists too; PATH still wins.
    touchExe(
      path.join(
        dir,
        'home',
        '.vscode',
        'extensions',
        'anthropic.claude-code-2.0.0',
        'resources',
        'native-binary',
        exeName,
      ),
    );
    const found = await resolveClaudeExecutable(
      deps({ env: { PATH: path.join(dir, 'bin'), PATHEXT: '.EXE' } }),
    );
    expect(found.path?.toLowerCase()).toBe(bin.toLowerCase());
    expect(found.source).toBe('path');
  });

  it('picks the newest VS Code extension copy by semver of the folder name', async () => {
    const ext = path.join(dir, 'home', '.vscode', 'extensions');
    const binIn = (folder: string) => path.join(ext, folder, 'resources', 'native-binary', exeName);
    const suffix = `-${process.platform}-${process.arch}`;
    touchExe(binIn(`anthropic.claude-code-2.9.0${suffix}`));
    const newest = touchExe(binIn(`anthropic.claude-code-2.10.1${suffix}`));
    touchExe(binIn(`anthropic.claude-code-2.10.0${suffix}`));
    // Newer, but without a binary: skipped.
    mkdirSync(path.join(ext, `anthropic.claude-code-3.0.0${suffix}`), { recursive: true });
    // Other platform: skipped.
    touchExe(binIn(`anthropic.claude-code-9.0.0-${process.platform === 'linux' ? 'darwin' : 'linux'}-x64`));
    // Unrelated extension.
    touchExe(binIn('anthropic.other-9.9.9'));
    const found = await resolveClaudeExecutable(deps());
    expect(found).toEqual({ path: newest, source: 'vscode' });
  });

  it('uses the cached download for the pinned version', async () => {
    const pkg: ClaudeSdkPackage = {
      version: '0.3.309',
      tarballUrl: 'https://x/y.tgz',
      integrity: 'sha512-x',
    };
    const key = claudePlatformKey(process.platform, process.arch, () => false);
    const cached = touchExe(
      claudeCachePath(path.join(dir, 'orchestra-home'), key, '0.3.309', process.platform),
    );
    const found = await resolveClaudeExecutable(deps({ packages: { [key]: pkg }, isMusl: () => false }));
    expect(found).toEqual({ path: cached, source: 'cache' });
    expect(cached).toBe(
      path.join(dir, 'orchestra-home', 'adapters', `claude-agent-sdk-${key}-0.3.309`, exeName),
    );
  });

  it('finds nothing and does not download outside a SEA', async () => {
    let downloads = 0;
    const found = await resolveClaudeExecutable(
      deps({
        packages: {
          [claudePlatformKey(process.platform, process.arch, () => false)]: {
            version: '1.0.0',
            tarballUrl: 'https://x',
            integrity: 'sha512-x',
          },
        },
        isMusl: () => false,
        download: async () => {
          downloads++;
          return 'never';
        },
      }),
    );
    expect(found).toEqual({});
    expect(downloads).toBe(0);
  });

  it('inside a SEA, names the pinned download for later but never downloads by itself', async () => {
    const key = claudePlatformKey(process.platform, process.arch, () => false);
    const pkg = { version: '1.0.0', tarballUrl: 'https://x', integrity: 'sha512-x' };
    const target = claudeCachePath(path.join(dir, 'orchestra-home'), key, '1.0.0', process.platform);
    let downloads = 0;
    const found = await resolveClaudeExecutable(
      deps({
        isSea: true,
        isMusl: () => false,
        packages: { [key]: pkg },
        download: async (_p, t) => {
          downloads++;
          return t;
        },
      }),
    );
    expect(found).toEqual({ pending: { pkg, target } });
    expect(downloads).toBe(0);

    const none = await resolveClaudeExecutable(deps({ isSea: true, isMusl: () => false, packages: {}, download: async () => 'x' }));
    expect(none.error).toMatch(/no pinned/);
  });

  it('also scans the Antigravity extensions folders, newest copy across all of them (P2.18)', async () => {
    const suffix = `-${process.platform}-${process.arch}`;
    const binIn = (root: string, folder: string) =>
      path.join(dir, 'home', root, 'extensions', folder, 'resources', 'native-binary', exeName);
    touchExe(binIn('.vscode', `anthropic.claude-code-2.1.0${suffix}`));
    const ide = touchExe(binIn('.antigravity-ide', `anthropic.claude-code-2.3.0${suffix}`));
    touchExe(binIn('.antigravity', `anthropic.claude-code-2.2.0${suffix}`));
    expect(await resolveClaudeExecutable(deps())).toEqual({ path: ide, source: 'vscode' });

    rmSync(path.join(dir, 'home'), { recursive: true, force: true });
    const only = touchExe(binIn('.antigravity', `anthropic.claude-code-1.0.0${suffix}`));
    expect(await resolveClaudeExecutable(deps())).toEqual({ path: only, source: 'vscode' });
  });
});

describe('prepareClaudeEnv: when the one-time download happens (P2.18 ruling)', () => {
  const key = () => claudePlatformKey(process.platform, process.arch, () => false);
  const pkg = { version: '1.0.0', tarballUrl: 'https://x', integrity: 'sha512-x' };
  const target = () => claudeCachePath(path.join(dir, 'orchestra-home'), key(), '1.0.0', process.platform);
  const seaDeps = (patch: Partial<ClaudeResolveDeps> = {}) =>
    deps({ isSea: true, isMusl: () => false, packages: { [key()]: pkg }, ...patch });

  it('a health probe never downloads: not ready, to be downloaded on first use, with the hint', async () => {
    let downloads = 0;
    const prepared = await prepareClaudeEnv(
      {},
      seaDeps({
        download: async (_p, t) => {
          downloads++;
          return t;
        },
      }),
      { mode: 'probe' },
    );
    expect(downloads).toBe(0);
    expect(prepared).toEqual({
      problem: { detail: CLAUDE_PENDING_DOWNLOAD, hint: CLAUDE_DOWNLOAD_HINT, deferred: true },
    });
    expect(CLAUDE_PENDING_DOWNLOAD).toBe('Claude Code will be downloaded on first use (~100 MB)');
  });

  it('a launch (startSession) downloads and waits for it, then tells how to sign in without `claude`', async () => {
    const statuses: InstallStatus[] = [];
    const prepared = await prepareClaudeEnv(
      {},
      seaDeps({
        download: async (p, t, onStatus) => {
          expect(p).toBe(pkg);
          onStatus?.({ state: 'done' });
          return t;
        },
      }),
      { mode: 'launch', onInstallStatus: (s) => statuses.push(s) },
    );
    expect(prepared.env?.['CLAUDE_CODE_EXECUTABLE']).toBe(target());
    expect(prepared.hint).toBe(CLAUDE_SIGN_IN_HINT);
    expect(CLAUDE_SIGN_IN_HINT).not.toMatch(/run `claude`/);
    expect(CLAUDE_SIGN_IN_HINT).toContain('CLAUDE_CODE_EXECUTABLE');
    expect(statuses).toEqual([{ state: 'done' }]);
  });

  it('a failed launch download is a problem with the hint and the error', async () => {
    const prepared = await prepareClaudeEnv(
      {},
      seaDeps({
        download: async () => {
          throw new Error('integrity mismatch');
        },
      }),
      { mode: 'launch' },
    );
    expect(prepared.env).toBeUndefined();
    expect(prepared.problem?.hint).toBe(CLAUDE_DOWNLOAD_HINT);
    expect(prepared.problem?.detail).toMatch(/integrity mismatch/);
  });

  it('an explicit check starts the download in the background and answers at once', async () => {
    let started = 0;
    const prepared = await prepareClaudeEnv(
      {},
      seaDeps({
        download: () => {
          started++;
          return new Promise<string>(() => {});
        },
        downloadStatus: () => ({ state: 'downloading', percent: 0 }),
      }),
      { mode: 'check' },
    );
    expect(started).toBe(1);
    expect(prepared.problem).toEqual({ detail: 'Downloading Claude Code… 0%', hint: CLAUDE_DOWNLOAD_HINT, deferred: true });
  });

  it('a probe during a download reports its progress, and after a failure the error', async () => {
    const during = await prepareClaudeEnv({}, seaDeps({ download: async (_p, t) => t, downloadStatus: () => ({ state: 'downloading', percent: 35 }) }), {
      mode: 'probe',
    });
    expect(during.problem?.detail).toBe('Downloading Claude Code… 35%');
    const failed = await prepareClaudeEnv({}, seaDeps({ download: async (_p, t) => t, downloadStatus: () => ({ state: 'failed', error: 'offline' }) }), {
      mode: 'probe',
    });
    expect(failed.problem).toMatchObject({ detail: 'Claude Code download failed: offline', deferred: true });
  });

  it('logs the chosen executable and where it came from', async () => {
    const bin = touchExe(path.join(dir, 'bin', exeName));
    const logs: string[] = [];
    await prepareClaudeEnv({}, deps({ env: { PATH: path.join(dir, 'bin'), PATHEXT: '.EXE' } }), {
      mode: 'probe',
      log: (m) => logs.push(m),
    });
    expect(logs.join('\n').toLowerCase()).toContain(`claude code executable: ${bin} (source: path)`.toLowerCase());

    logs.length = 0;
    await prepareClaudeEnv({ CLAUDE_CODE_EXECUTABLE: '/mine/claude' }, deps(), { mode: 'probe', log: (m) => logs.push(m) });
    expect(logs).toEqual(['Claude Code executable: /mine/claude (source: env)']);

    logs.length = 0;
    const ext = touchExe(
      path.join(dir, 'home', '.vscode', 'extensions', 'anthropic.claude-code-2.0.0', 'resources', 'native-binary', exeName),
    );
    rmSync(path.join(dir, 'bin'), { recursive: true, force: true });
    const viaExt = await prepareClaudeEnv({}, deps(), { mode: 'probe', log: (m) => logs.push(m) });
    expect(logs).toEqual([`Claude Code executable: ${ext} (source: vscode-ext)`]);
    expect(viaExt.hint).toBe(CLAUDE_SIGN_IN_HINT);
  });
});

describe('prepareClaudeEnv', () => {
  it('passes the resolved binary as CLAUDE_CODE_EXECUTABLE', async () => {
    const bin = touchExe(path.join(dir, 'bin', exeName));
    const prepared = await prepareClaudeEnv(
      {},
      deps({ env: { PATH: path.join(dir, 'bin'), PATHEXT: '.EXE' } }),
    );
    expect(prepared.env?.['CLAUDE_CODE_EXECUTABLE']?.toLowerCase()).toBe(bin.toLowerCase());
    expect(prepared.problem).toBeUndefined();
  });

  it('does not override CLAUDE_CODE_EXECUTABLE set in the agent env or the process env', async () => {
    touchExe(path.join(dir, 'bin', exeName));
    const pathEnv = { PATH: path.join(dir, 'bin'), PATHEXT: '.EXE' };
    expect(await prepareClaudeEnv({ CLAUDE_CODE_EXECUTABLE: '/mine' }, deps({ env: pathEnv }))).toEqual({});
    expect(
      await prepareClaudeEnv({}, deps({ env: { ...pathEnv, CLAUDE_CODE_EXECUTABLE: '/theirs' } })),
    ).toEqual({});
  });

  it('sets nothing when nothing is found outside a SEA (the adapter uses its own package)', async () => {
    expect(await prepareClaudeEnv({}, deps())).toEqual({});
  });

});

describe('claudePlatformKey', () => {
  it('names the optional package suffix, with the libc variant on Linux', () => {
    expect(claudePlatformKey('win32', 'x64', () => false)).toBe('win32-x64');
    expect(claudePlatformKey('darwin', 'arm64', () => true)).toBe('darwin-arm64');
    expect(claudePlatformKey('linux', 'x64', () => false)).toBe('linux-x64');
    expect(claudePlatformKey('linux', 'arm64', () => true)).toBe('linux-arm64-musl');
  });
});

describe('readClaudeSdkPackages', () => {
  it('reads the pinned platform packages and their integrity from the real lockfile', () => {
    const lock = readFileSync(new URL('../../../../pnpm-lock.yaml', import.meta.url), 'utf8');
    const packages = readClaudeSdkPackages(lock);
    for (const key of [
      'win32-x64',
      'linux-x64',
      'linux-arm64',
      'linux-x64-musl',
      'darwin-x64',
      'darwin-arm64',
    ]) {
      expect(packages[key]?.version).toBe('0.3.309');
      expect(packages[key]?.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
    }
    expect(packages['win32-x64']).toEqual({
      version: '0.3.309',
      tarballUrl:
        'https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-win32-x64/-/claude-agent-sdk-win32-x64-0.3.309.tgz',
      integrity:
        'sha512-otGHQimz6F++6SajGqSAKBclRPGTn60cx+8u3dnhMa5yovKZ5SgChFgstFsiDIWr/ZBqpJysvFemSgHX61mlmQ==',
    });
  });
});

// --- downloader ---------------------------------------------------------------------------------

function tarEntry(name: string, body: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000755\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, pad]);
}

function fakeTarball(binary: Buffer): Buffer {
  return gzipSync(
    Buffer.concat([
      tarEntry('package/package.json', Buffer.from('{"name":"fake"}')),
      tarEntry('package/README.md', Buffer.alloc(700, 'r')),
      tarEntry(`package/${exeName}`, binary),
      Buffer.alloc(1024),
    ]),
  );
}

const quiet = (): void => {};
const integrityOf = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;

function fakeFetch(body: Buffer) {
  const calls: string[] = [];
  const fetch = async (url: string | URL | Request): Promise<Response> => {
    calls.push(String(url));
    await new Promise((r) => setTimeout(r, 10));
    return new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

describe('ClaudeBinaryDownloader', () => {
  const binary = Buffer.concat([Buffer.from('MZ fake claude '), Buffer.alloc(3000, 7)]);
  const tarball = fakeTarball(binary);
  const pkg: ClaudeSdkPackage = {
    version: '0.0.1',
    tarballUrl: 'https://registry.npmjs.org/fake/-/fake-0.0.1.tgz',
    integrity: integrityOf(tarball),
  };
  const target = () => claudeCachePath(path.join(dir, 'oh'), 'test-key', '0.0.1', process.platform);

  it('verifies the integrity, extracts only the binary and caches it', async () => {
    const { fetch, calls } = fakeFetch(tarball);
    const logs: string[] = [];
    const downloader = new ClaudeBinaryDownloader({ fetch, log: (m) => logs.push(m) });
    const file = await downloader.ensure(pkg, target());
    expect(file).toBe(target());
    expect(readFileSync(file)).toEqual(binary);
    expect(readdirSync(path.dirname(file))).toEqual([exeName]);
    expect(readdirSync(path.join(dir, 'oh', 'adapters'))).toEqual([path.basename(path.dirname(file))]);
    expect(calls).toEqual([pkg.tarballUrl]);
    expect(logs.join('\n')).toMatch(/download/i);
  });

  it('rejects an integrity mismatch and leaves nothing in the cache', async () => {
    const { fetch } = fakeFetch(fakeTarball(Buffer.from('tampered')));
    const downloader = new ClaudeBinaryDownloader({ fetch, log: quiet });
    await expect(downloader.ensure(pkg, target())).rejects.toThrow(/integrity/i);
    expect(existsSync(target())).toBe(false);
    expect(readdirSync(path.join(dir, 'oh', 'adapters'))).toEqual([]);
  });

  it('uses the cache on the second call without fetching', async () => {
    const { fetch, calls } = fakeFetch(tarball);
    await new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(pkg, target());
    const again = await new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(pkg, target());
    expect(again).toBe(target());
    expect(calls).toHaveLength(1);
  });

  it('fetches once for concurrent calls', async () => {
    const { fetch, calls } = fakeFetch(tarball);
    const downloader = new ClaudeBinaryDownloader({ fetch, log: quiet });
    const files = await Promise.all([
      downloader.ensure(pkg, target()),
      downloader.ensure(pkg, target()),
      downloader.ensure(pkg, target()),
    ]);
    expect(new Set(files)).toEqual(new Set([target()]));
    expect(calls).toHaveLength(1);
  });

  it('publishes progress at most once per 5 %, then done (P2.18)', async () => {
    // Many small chunks: an unthrottled meter would report hundreds of times.
    const fetch = (async () => {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < tarball.length; i += 7) chunks.push(new Uint8Array(tarball.subarray(i, i + 7)));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks.shift();
          if (next) controller.enqueue(next);
          else controller.close();
        },
      });
      return new Response(body, { headers: { 'content-length': String(tarball.length) } });
    }) as typeof globalThis.fetch;
    const statuses: InstallStatus[] = [];
    await new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(pkg, target(), quiet, (s) => statuses.push(s));
    const progress = statuses.filter((s) => s.state === 'progress').map((s) => (s as { detail: string }).detail);
    const percents = progress.map((d) => Number(/(\d+)%/.exec(d)?.[1]));
    expect(progress[0]).toBe('Downloading Claude Code… 0%');
    expect(percents.length).toBeLessThanOrEqual(21);
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]! - percents[i - 1]!).toBeGreaterThanOrEqual(5);
      expect(percents[i]! % 5).toBe(0);
    }
    expect(statuses.at(-1)).toEqual({ state: 'done' });
  });

  it('aborts a download that stalls, and reports it failed (P2.18)', async () => {
    let cancelled = false;
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(tarball.subarray(0, 100)));
          init?.signal?.addEventListener('abort', () => {
            cancelled = true;
            controller.error(new Error('aborted'));
          });
        },
      });
      return new Response(body, { headers: { 'content-length': String(tarball.length) } });
    }) as typeof globalThis.fetch;
    const statuses: InstallStatus[] = [];
    const downloader = new ClaudeBinaryDownloader({ fetch, log: quiet, stallMs: 50 });
    await expect(downloader.ensure(pkg, target(), quiet, (s) => statuses.push(s))).rejects.toThrow(/stalled/);
    expect(cancelled).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ state: 'failed' });
    expect(downloader.status(target())).toMatchObject({ state: 'failed' });
    expect(existsSync(target())).toBe(false);
  });

  it('sweeps .download-* folders older than an hour before a new download (P2.18)', async () => {
    const adapters = path.join(dir, 'oh', 'adapters');
    const old = path.join(adapters, '.download-old1');
    const fresh = path.join(adapters, '.download-fresh');
    mkdirSync(old, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    writeFileSync(path.join(old, 'package.tgz'), 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(path.join(old, 'package.tgz'), twoHoursAgo, twoHoursAgo);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    const { fetch } = fakeFetch(tarball);
    await new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(pkg, target());
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('never sweeps a .download-* folder created long ago whose files are still being written (P2.19 M7)', async () => {
    const adapters = path.join(dir, 'oh', 'adapters');
    // Another core's download that started 2 h ago on a slow link: the folder is old, its tarball is not.
    const active = path.join(adapters, '.download-active');
    mkdirSync(path.join(active, 'nested'), { recursive: true });
    writeFileSync(path.join(active, 'package.tgz'), 'partial');
    writeFileSync(path.join(active, 'nested', 'claude'), 'partial');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(path.join(active, 'package.tgz'), twoHoursAgo, twoHoursAgo);
    utimesSync(path.join(active, 'nested'), twoHoursAgo, twoHoursAgo);
    utimesSync(active, twoHoursAgo, twoHoursAgo);
    // An idle one: nothing in it changed for 2 h, down to the nested file.
    const idle = path.join(adapters, '.download-idle');
    mkdirSync(path.join(idle, 'nested'), { recursive: true });
    writeFileSync(path.join(idle, 'nested', 'claude'), 'x');
    for (const p of [path.join(idle, 'nested', 'claude'), path.join(idle, 'nested'), idle]) {
      utimesSync(p, twoHoursAgo, twoHoursAgo);
    }
    const { fetch } = fakeFetch(tarball);
    await new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(pkg, target());
    expect(existsSync(active)).toBe(true);
    expect(existsSync(idle)).toBe(false);
  });

  it('reports an HTTP failure and a tarball without the binary', async () => {
    const notFound = (async () => new Response('nope', { status: 404 })) as typeof globalThis.fetch;
    await expect(
      new ClaudeBinaryDownloader({ fetch: notFound, log: quiet }).ensure(pkg, target()),
    ).rejects.toThrow(/404/);

    const empty = gzipSync(
      Buffer.concat([tarEntry('package/package.json', Buffer.from('{}')), Buffer.alloc(1024)]),
    );
    const { fetch } = fakeFetch(empty);
    await expect(
      new ClaudeBinaryDownloader({ fetch, log: quiet }).ensure(
        { ...pkg, integrity: integrityOf(empty) },
        target(),
      ),
    ).rejects.toThrow(/not found in/);
    expect(existsSync(target())).toBe(false);
  });
});
