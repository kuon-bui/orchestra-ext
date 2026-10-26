import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { GitCli, GitError } from './git.ts';

/** Files the orchestrator writes into a worktree; they must never end up in a commit. */
export const WORKTREE_EXCLUDES = [
  'ORCHESTRA_TASK.md',
  'ORCHESTRA_RESULT.json',
  'ORCHESTRA_DIFF.patch',
] as const;

const IDENTITY_ARGS = [
  '-c',
  'user.name=Orchestra',
  '-c',
  'user.email=orchestra@localhost',
  // The orchestrator's own commits must not depend on (or block on) the user's signing setup.
  '-c',
  'commit.gpgsign=false',
];

const OID_RE = /^[0-9a-f]{40,64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export type WorkspaceManagerOptions = {
  repoPath: string;
  /** Per-repo data dir (`repoDataDir(repo)`); worktrees live under `<dataDir>/worktrees`. */
  dataDir: string;
  git?: GitCli;
  sleep?: (ms: number) => Promise<void>;
};

export type CreateWorktreeInput = {
  taskId: string;
  /** Subtask key, or `plan` / `integration`. */
  key: string;
  branch: string;
  /** Used only when `branch` does not exist yet. */
  startPoint: string;
};

export type NameStatus = { path: string; status: string };

export type MergeCheck = { clean: true; tree: string } | { clean: false; conflicts: string[] };

export type StatusSnapshot = { head: string; status: string };

function assertSegment(label: string, value: string): void {
  if (!SAFE_SEGMENT.test(value) || value.includes('..')) {
    throw new Error(`invalid ${label} for a worktree path: ${JSON.stringify(value)}`);
  }
}

function splitNul(output: string): string[] {
  return output.split('\0').filter((part) => part !== '');
}

export class WorkspaceManager {
  readonly repoPath: string;
  readonly dataDir: string;
  private readonly git: GitCli;

  constructor(options: WorkspaceManagerOptions) {
    this.repoPath = options.repoPath;
    this.dataDir = options.dataDir;
    this.git = options.git ?? new GitCli({ cwd: options.repoPath, sleep: options.sleep });
  }

  headCommit(): Promise<string> {
    return this.git.text(['rev-parse', 'HEAD']);
  }

  async createBranch(name: string, at: string): Promise<void> {
    await this.git.run(['branch', name, at]);
  }

  async branchExists(name: string): Promise<boolean> {
    const result = await this.git.run(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], {
      allowFail: true,
    });
    return result.code === 0;
  }

  async deleteBranch(name: string): Promise<void> {
    // -D: subtask branches are merged into the integration branch, not into the main repo's HEAD.
    await this.git.run(['branch', '-D', name]);
  }

  async createWorktree(input: CreateWorktreeInput): Promise<string> {
    assertSegment('taskId', input.taskId);
    assertSegment('key', input.key);
    const worktree = path.resolve(this.dataDir, 'worktrees', input.taskId, input.key);
    mkdirSync(path.dirname(worktree), { recursive: true });

    if (await this.branchExists(input.branch)) {
      await this.git.run(['worktree', 'add', worktree, input.branch]);
    } else {
      await this.git.run(['worktree', 'add', '-b', input.branch, worktree, input.startPoint]);
    }
    await this.excludeOrchestraFiles(worktree);
    return worktree;
  }

  /** Commits everything in the worktree; null when there was nothing to commit. */
  async commitAll(worktree: string, message: string): Promise<string | null> {
    await this.git.run(['add', '-A'], { cwd: worktree });
    // Exit 0 = nothing staged, 1 = staged changes; anything else is a real failure.
    const staged = await this.git.run(['diff', '--cached', '--quiet'], { cwd: worktree, allowFail: true });
    if (staged.code === 0) return null;
    if (staged.code !== 1)
      throw new Error(`git diff --cached failed (exit ${staged.code}): ${staged.stderr}`);
    await this.git.run([...IDENTITY_ARGS, 'commit', '-m', message], { cwd: worktree });
    return this.git.text(['rev-parse', 'HEAD'], { cwd: worktree });
  }

  async diff(baseRef: string, headRef: string, options: { cwd?: string } = {}): Promise<string> {
    const result = await this.git.run(
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', baseRef, headRef],
      options,
    );
    return result.stdout;
  }

  async diffNameStatus(
    baseRef: string,
    headRef: string,
    options: { cwd?: string } = {},
  ): Promise<NameStatus[]> {
    const { stdout } = await this.git.run(
      ['diff', '--name-status', '-z', '--no-renames', baseRef, headRef],
      options,
    );
    const parts = splitNul(stdout);
    const entries: NameStatus[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      entries.push({ status: parts[i] as string, path: parts[i + 1] as string });
    }
    return entries;
  }

  async checkMerge(targetBranch: string, sourceBranch: string): Promise<MergeCheck> {
    const args = [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      targetBranch,
      sourceBranch,
    ];
    const result = await this.git.run(args, { allowFail: true });
    // Exit 1 also covers "cannot merge this ref"; only a leading tree OID means a real conflict report.
    const [tree = '', ...conflicts] = splitNul(result.stdout);
    if (result.code > 1 || (result.code === 1 && !OID_RE.test(tree))) {
      throw new GitError(args, this.repoPath, result.code, result.stderr);
    }
    return result.code === 0 ? { clean: true, tree } : { clean: false, conflicts };
  }

  /** On failure (typically conflicts) the half-done merge is aborted before the error is rethrown. */
  async mergeNoFf(worktree: string, sourceBranch: string, message: string): Promise<string> {
    try {
      await this.git.run([...IDENTITY_ARGS, 'merge', '--no-ff', '-m', message, sourceBranch], {
        cwd: worktree,
      });
    } catch (error) {
      await this.git.run(['merge', '--abort'], { cwd: worktree, allowFail: true });
      throw error;
    }
    return this.git.text(['rev-parse', 'HEAD'], { cwd: worktree });
  }

  async readFileAtRef(ref: string, filePath: string): Promise<string> {
    const { stdout } = await this.git.run(['show', `${ref}:${filePath.replaceAll('\\', '/')}`]);
    return stdout;
  }

  async removeWorktree(worktree: string, options: { force?: boolean } = {}): Promise<void> {
    const args = ['worktree', 'remove', ...(options.force ? ['--force'] : []), worktree];
    if (!options.force) {
      await this.git.run(args);
      return;
    }
    const result = await this.git.run(args, { allowFail: true });
    if (result.code === 0) return;
    // Windows can keep a handle on the directory (an agent that has just exited); fall back to
    // deleting it ourselves and dropping the stale registration.
    rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await this.pruneWorktrees();
  }

  async pruneWorktrees(): Promise<void> {
    await this.git.run(['worktree', 'prune']);
  }

  /**
   * Stashes tracked and untracked changes (spec 13, agent crash). Returns the stash commit, or null when
   * the worktree was clean. Ignored files (the ORCHESTRA_* ones) are left alone.
   */
  async stashUncommitted(worktree: string, message: string): Promise<string | null> {
    const before = await this.stashTip(worktree);
    await this.git.run([...IDENTITY_ARGS, 'stash', 'push', '--include-untracked', '-m', message], {
      cwd: worktree,
    });
    const after = await this.stashTip(worktree);
    return after === before ? null : after;
  }

  async statusSnapshot(): Promise<StatusSnapshot> {
    // Optional locks off: a read-only status must not fight the user's own git for index.lock.
    const env = { GIT_OPTIONAL_LOCKS: '0' };
    const head = await this.git.run(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
    const status = await this.git.run(['status', '--porcelain=v1', '-z'], { env });
    return { head: head.stdout.trim(), status: status.stdout };
  }

  async mainRepoUnchanged(before: StatusSnapshot): Promise<boolean> {
    const now = await this.statusSnapshot();
    return now.head === before.head && now.status === before.status;
  }

  private async stashTip(cwd: string): Promise<string> {
    const result = await this.git.run(['rev-parse', '--verify', '-q', 'refs/stash'], {
      cwd,
      allowFail: true,
    });
    return result.stdout.trim();
  }

  // In a linked worktree `info/exclude` resolves to the main repo's shared file (see docs/decisions.md);
  // the names are harmless to exclude there too.
  private async excludeOrchestraFiles(worktree: string): Promise<void> {
    const raw = await this.git.text(['rev-parse', '--git-path', 'info/exclude'], { cwd: worktree });
    const excludeFile = path.resolve(worktree, raw);
    let existing = '';
    try {
      existing = readFileSync(excludeFile, 'utf8');
    } catch {
      mkdirSync(path.dirname(excludeFile), { recursive: true });
    }
    const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
    const missing = WORKTREE_EXCLUDES.filter((name) => !present.has(name));
    if (missing.length === 0) return;
    const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
    appendFileSync(excludeFile, `${prefix}${missing.join('\n')}\n`);
  }
}
