import { execFile } from 'node:child_process';

export type GitResult = { stdout: string; stderr: string; code: number };

export type GitRunOptions = {
  cwd?: string;
  /** Resolve with the result instead of throwing on a non-zero exit code. */
  allowFail?: boolean;
  /** Extra environment variables, merged over the defaults. */
  env?: Record<string, string>;
};

export type GitCliOptions = {
  /** Working directory for commands that do not pass their own `cwd`. */
  cwd: string;
  sleep?: (ms: number) => Promise<void>;
  /** Total attempts for a command that fails on a lock file. */
  maxAttempts?: number;
  retryDelayMs?: number;
  platform?: NodeJS.Platform;
};

export class GitError extends Error {
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stderr: string;
  readonly cwd: string;

  constructor(args: readonly string[], cwd: string, code: number | null, stderr: string, cause?: unknown) {
    const detail = stderr.trim() || (cause instanceof Error ? cause.message : 'no output');
    super(`git ${args.join(' ')} failed${code === null ? '' : ` (exit ${code})`}: ${detail}`, { cause });
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stderr = stderr;
    this.cwd = cwd;
  }
}

const LOCK_RE = /index\.lock|Unable to create '[^']*\.lock'/;
// A full-repo diff can be large; the default 1 MiB would fail it.
const MAX_BUFFER = 512 * 1024 * 1024;
const MIN_GIT: readonly [number, number] = [2, 38];

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function parseGitVersion(output: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export class GitCli {
  readonly cwd: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly baseArgs: string[];

  constructor(options: GitCliOptions) {
    this.cwd = options.cwd;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    // Only longpaths is forced: the user's autocrlf and other settings must keep applying to their repo.
    this.baseArgs = (options.platform ?? process.platform) === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  }

  async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
    const cwd = options.cwd ?? this.cwd;
    for (let attempt = 1; ; attempt++) {
      const result = await this.exec(args, cwd, options.env);
      if (result.code === 0) return result;
      // Even with allowFail a lock error is retried: it is not the answer the caller asked for.
      if (LOCK_RE.test(result.stderr) && attempt < this.maxAttempts) {
        await this.sleep(this.retryDelayMs);
        continue;
      }
      if (options.allowFail) return result;
      throw new GitError(args, cwd, result.code, result.stderr);
    }
  }

  /** Trimmed stdout of a command that must succeed. */
  async text(args: readonly string[], options: GitRunOptions = {}): Promise<string> {
    return (await this.run(args, options)).stdout.trim();
  }

  async gitVersion(): Promise<string> {
    return (await this.text(['--version'])).replace(/^git version\s+/, '');
  }

  /** `merge-tree --write-tree` (used for conflict checks) needs git >= 2.38. */
  async assertSupported(): Promise<void> {
    const version = await this.gitVersion();
    const parsed = parseGitVersion(version);
    const [major, minor] = parsed ?? [0, 0];
    if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) {
      throw new Error(`git ${MIN_GIT.join('.')} or newer is required (found "${version}")`);
    }
  }

  private exec(args: readonly string[], cwd: string, env?: Record<string, string>): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        [...this.baseArgs, ...args],
        {
          cwd,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env },
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ stdout, stderr, code: 0 });
          // A numeric code is git's own exit status; a string (ENOENT, ...) means git never ran.
          if (typeof error.code === 'number') return resolve({ stdout, stderr, code: error.code });
          reject(new GitError(args, cwd, null, stderr, error));
        },
      );
    });
  }
}
