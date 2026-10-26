import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type TempRepo = {
  /** Absolute path of the repo (real path, native separators). */
  path: string;
  /** Run git in the repo (or in `cwd`) and return trimmed stdout. */
  git(args: string[], cwd?: string): string;
  /** Write a file (creating folders) relative to the repo and return its absolute path. */
  write(relPath: string, content: string): string;
  cleanup(): void;
};

export type TempRepoOptions = {
  /** Directory name of the repo inside its temp parent; lets tests exercise paths with spaces. */
  name?: string;
};

export function createTempRepo(options: TempRepoOptions = {}): TempRepo {
  const parent = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-git-')));
  const repo = path.join(parent, options.name ?? 'repo');
  mkdirSync(repo, { recursive: true });

  const git = (args: string[], cwd: string = repo): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const write = (relPath: string, content: string): string => {
    const file = path.join(repo, relPath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };

  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'commit.gpgsign', 'false']);
  write('README.md', '# temp repo\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'initial']);

  return {
    path: repo,
    git,
    write,
    cleanup: () => rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}
