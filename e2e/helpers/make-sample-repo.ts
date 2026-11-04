import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAMPLE_REPO_TEMPLATE = fileURLToPath(new URL('../fixtures/sample-repo/', import.meta.url));

export type SampleRepo = {
  /** Absolute real path of the repo. */
  path: string;
  /** Runs git in the repo (or in `cwd`) and returns trimmed stdout. */
  git(args: string[], cwd?: string): string;
  cleanup(): void;
};

/**
 * Copies the sample project to a fresh temp directory and makes it a git repo with one commit on
 * `main`. Identity and `core.autocrlf` are set locally so the result does not depend on the machine's
 * git config. Self-contained on purpose: core's tests import it by relative path (test-only).
 */
export function makeSampleRepo(): SampleRepo {
  const parent = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-sample-')));
  const repo = path.join(parent, 'sample-repo');
  cpSync(SAMPLE_REPO_TEMPLATE, repo, { recursive: true });

  const git = (args: string[], cwd: string = repo): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'initial']);

  return {
    path: repo,
    git,
    cleanup: () => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }),
  };
}
