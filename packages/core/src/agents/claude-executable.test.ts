import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_DOWNLOAD_HINT,
  ClaudeBinaryDownloader,
  claudeCachePath,
  claudePlatformKey,
  prepareClaudeEnv,
  readClaudeSdkPackages,
  resolveClaudeExecutable,
} from './claude-executable.ts';
import type { ClaudeResolveDeps, ClaudeSdkPackage } from './claude-executable.ts';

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

  it('downloads inside a SEA when nothing else is found, and reports a failed download', async () => {
    const key = claudePlatformKey(process.platform, process.arch, () => false);
    const pkg = { version: '1.0.0', tarballUrl: 'https://x', integrity: 'sha512-x' };
    const target = claudeCachePath(path.join(dir, 'orchestra-home'), key, '1.0.0', process.platform);
    const ok = await resolveClaudeExecutable(
      deps({
        isSea: true,
        isMusl: () => false,
        packages: { [key]: pkg },
        download: async (p, t) => {
          expect(p).toBe(pkg);
          expect(t).toBe(target);
          return t;
        },
      }),
    );
    expect(ok).toEqual({ path: target, source: 'download' });

    const failed = await resolveClaudeExecutable(
      deps({
        isSea: true,
        isMusl: () => false,
        packages: { [key]: pkg },
        download: async () => {
          throw new Error('offline');
        },
      }),
    );
    expect(failed.path).toBeUndefined();
    expect(failed.error).toMatch(/offline/);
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

  it('reports a problem with the hint and the error when the SEA download fails', async () => {
    const key = claudePlatformKey(process.platform, process.arch, () => false);
    const prepared = await prepareClaudeEnv(
      {},
      deps({
        isSea: true,
        isMusl: () => false,
        packages: { [key]: { version: '1.0.0', tarballUrl: 'https://x', integrity: 'sha512-x' } },
        download: async () => {
          throw new Error('integrity mismatch');
        },
      }),
    );
    expect(prepared.env).toBeUndefined();
    expect(prepared.problem?.hint).toBe(CLAUDE_DOWNLOAD_HINT);
    expect(prepared.problem?.detail).toMatch(/integrity mismatch/);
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
