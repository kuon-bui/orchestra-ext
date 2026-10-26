import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempRepo, type TempRepo } from '../../test/helpers/temp-repo.ts';
import { GitCli, GitError, parseGitVersion } from './git.ts';

let repo: TempRepo;

beforeEach(() => {
  repo = createTempRepo();
});

afterEach(() => {
  repo.cleanup();
});

function lockFile(): string {
  return path.join(repo.path, '.git', 'index.lock');
}

describe('GitCli', () => {
  it('returns stdout, stderr and the exit code', async () => {
    const git = new GitCli({ cwd: repo.path });
    const result = await git.run(['rev-parse', 'HEAD']);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(repo.git(['rev-parse', 'HEAD']));
  });

  it('throws GitError carrying stderr on a non-zero exit', async () => {
    const git = new GitCli({ cwd: repo.path });
    const error = await git.run(['log', 'no-such-ref']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).code).not.toBe(0);
    expect((error as GitError).stderr).toContain('no-such-ref');
    expect((error as GitError).message).toContain('no-such-ref');
  });

  it('returns the failing result when allowFail is set', async () => {
    const git = new GitCli({ cwd: repo.path });
    const result = await git.run(['rev-parse', '--verify', '-q', 'no-such-ref'], { allowFail: true });
    expect(result.code).not.toBe(0);
  });

  it('honours a per-call cwd', async () => {
    const git = new GitCli({ cwd: path.dirname(repo.path) });
    expect(await git.text(['rev-parse', '--show-toplevel'], { cwd: repo.path })).toBeTruthy();
  });

  it('reports the git version and accepts a supported one', async () => {
    const git = new GitCli({ cwd: repo.path });
    expect(await git.gitVersion()).toMatch(/^\d+\.\d+/);
    await expect(git.assertSupported()).resolves.toBeUndefined();
  });

  it('parses version strings', () => {
    expect(parseGitVersion('2.55.0.windows.3')).toEqual([2, 55, 0]);
    expect(parseGitVersion('2.38')).toEqual([2, 38, 0]);
    expect(parseGitVersion('nonsense')).toBeNull();
  });

  describe('lock retry', () => {
    it('retries after a stale index.lock disappears', async () => {
      writeFileSync(lockFile(), '');
      repo.write('a.txt', 'a');
      const sleeps: number[] = [];
      const git = new GitCli({
        cwd: repo.path,
        sleep: async (ms) => {
          sleeps.push(ms);
          rmSync(lockFile(), { force: true });
        },
      });
      await git.run(['add', '-A']);
      expect(sleeps).toEqual([1000]);
      expect(repo.git(['status', '--porcelain'])).toBe('A  a.txt');
    });

    it('gives up after 5 attempts with a GitError mentioning the lock', async () => {
      writeFileSync(lockFile(), '');
      repo.write('a.txt', 'a');
      let sleeps = 0;
      const git = new GitCli({
        cwd: repo.path,
        sleep: async () => {
          sleeps++;
        },
      });
      const error = await git.run(['add', '-A']).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GitError);
      expect((error as GitError).stderr).toContain('index.lock');
      expect(sleeps).toBe(4);
    });

    it('does not retry unrelated failures', async () => {
      let sleeps = 0;
      const git = new GitCli({
        cwd: repo.path,
        sleep: async () => {
          sleeps++;
        },
      });
      await expect(git.run(['rev-parse', '--verify', 'no-such-ref'])).rejects.toBeInstanceOf(GitError);
      expect(sleeps).toBe(0);
    });
  });
});
