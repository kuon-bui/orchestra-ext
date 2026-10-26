import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { orchestraHome, repoDataDir, repoHash } from './paths.ts';

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-paths-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

function flipFirstLetterCase(s: string): string {
  const first = s.charAt(0);
  const flipped = first === first.toLowerCase() ? first.toUpperCase() : first.toLowerCase();
  return flipped + s.slice(1);
}

describe('paths', () => {
  it('orchestraHome honours ORCHESTRA_HOME and defaults to ~/.orchestra', () => {
    expect(orchestraHome()).toBe(path.join(tmp, 'home'));
    delete process.env.ORCHESTRA_HOME;
    expect(orchestraHome()).toBe(path.join(os.homedir(), '.orchestra'));
  });

  it('repoHash is the first 16 hex chars of a sha256 digest, stable across spellings of the same path', () => {
    const repo = path.join(tmp, 'repo');
    mkdirSync(path.join(repo, 'sub'), { recursive: true });
    const hash = repoHash(repo);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(repoHash(repo + path.sep)).toBe(hash);
    expect(repoHash(path.join(repo, 'sub', '..'))).toBe(hash);
    expect(repoHash(path.join(repo, '.'))).toBe(hash);
    expect(repoHash(path.join(tmp, 'other'))).not.toBe(hash);
  });

  it.skipIf(process.platform !== 'win32')(
    'repoHash ignores drive-letter case and slash style on Windows',
    () => {
      const repo = path.join(tmp, 'repo');
      mkdirSync(repo);
      expect(repoHash(flipFirstLetterCase(repo))).toBe(repoHash(repo));
      expect(repoHash(repo.replaceAll('\\', '/'))).toBe(repoHash(repo));
    },
  );

  it('repoDataDir creates <home>/repos/<hash> and is idempotent', () => {
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo);
    const dir = repoDataDir(repo);
    expect(dir).toBe(path.join(tmp, 'home', 'repos', repoHash(repo)));
    expect(statSync(dir).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(repoDataDir(repo)).toBe(dir);
  });
});
