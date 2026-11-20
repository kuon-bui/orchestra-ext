import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { GitCli, GitError } from './git.ts';

/** Files the orchestrator writes into a worktree; they must never end up in a commit. */
export const WORKTREE_EXCLUDES = [
  'ORCHESTRA_TASK.md',
  'ORCHESTRA_RESULT.json',
  'ORCHESTRA_DIFF.patch',
  '.claude/settings.local.json',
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

// Windows keeps a handle on a directory an agent has just left; git then reports one of these.
const BUSY_RE =
  /permission denied|resource busy|used by another process|directory not empty|failed to delete/i;
const OID_RE = /^[0-9a-f]{40,64}$/;
const CONFLICT_MARKER_RE = /^(?:<{7}|>{7}|\|{7})(?: |\r?$)/m;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Longest worktree path git 2.55 for Windows accepts: 215 characters work, 216 fail with
 * "'$GIT_DIR' too big" (found empirically; the length of the main repo's path does not matter).
 */
export const WIN32_MAX_WORKTREE_PATH = 215;

export type WorkspaceManagerOptions = {
  repoPath: string;
  /** Per-repo data dir (`repoDataDir(repo)`); worktrees live under `<dataDir>/worktrees`. */
  dataDir: string;
  git?: GitCli;
  sleep?: (ms: number) => Promise<void>;
  platform?: NodeJS.Platform;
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

function realOrResolved(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootReal = norm(realOrResolved(root));
  const candReal = norm(realOrResolved(candidate));
  return candReal.startsWith(rootReal + path.sep);
}

/** Where `saveUncommitted` may keep the changes of failed runs. */
export const SAVE_REF_PREFIX = 'refs/orchestra/';

/** `saveUncommitted` kept the changes under `saved.ref` but could not reset the worktree afterwards. */
export class WorktreeResetError extends Error {
  readonly worktree: string;
  readonly saved: { ref: string; commit: string };

  constructor(worktree: string, saved: { ref: string; commit: string }, cause: unknown) {
    super(
      `saved ${saved.ref} but could not reset ${worktree}: ${cause instanceof Error ? cause.message : String(cause)}`,
      {
        cause,
      },
    );
    this.name = 'WorktreeResetError';
    this.worktree = worktree;
    this.saved = saved;
  }
}

const ORCHESTRA_DIR = '.orchestra/';

/** Drops the `-z` porcelain v1 entries whose paths all lie in `.orchestra/` (a rename or copy has two). */
function withoutOrchestraDir(status: string): string {
  const parts = splitNul(status);
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    const xy = entry.slice(0, 2);
    const paths = [entry.slice(3)];
    if (xy.includes('R') || xy.includes('C')) paths.push(parts[++i] ?? '');
    if (paths.every((p) => p.startsWith(ORCHESTRA_DIR))) continue;
    kept.push(entry, ...paths.slice(1));
  }
  return kept.map((part) => `${part}\0`).join('');
}

/** Path to porcelain `XY` code of every `-z` v1 entry; a rename or copy contributes both of its paths. */
function statusEntries(status: string): Map<string, string> {
  const parts = splitNul(status);
  const entries = new Map<string, string>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    const xy = entry.slice(0, 2);
    entries.set(entry.slice(3), xy);
    if (xy.includes('R') || xy.includes('C')) {
      const from = parts[++i];
      if (from !== undefined) entries.set(from, xy);
    }
  }
  return entries;
}

function splitNul(output: string): string[] {
  return output.split('\0').filter((part) => part !== '');
}

export class WorkspaceManager {
  readonly repoPath: string;
  readonly dataDir: string;
  private readonly git: GitCli;
  private readonly platform: NodeJS.Platform;

  constructor(options: WorkspaceManagerOptions) {
    this.repoPath = options.repoPath;
    this.dataDir = options.dataDir;
    this.platform = options.platform ?? process.platform;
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

  async currentBranch(): Promise<string> {
    return this.git.text(['branch', '--show-current']);
  }

  async listBranches(pattern = 'refs/heads/**'): Promise<string[]> {
    const raw = await this.git.text(['for-each-ref', '--format=%(refname:short)', pattern], {
      allowFail: true,
    });
    return raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  async deleteTaskBranches(
    taskId: string,
    options: { keepBranches?: boolean; keepIntegration?: boolean; branchPrefix?: string } = {},
  ): Promise<void> {
    assertSegment('taskId', taskId);
    const prefix = options.branchPrefix ?? 'orchestra/';
    const subtaskPrefix = `${prefix}${taskId}-`;
    const integrationBranch = `${prefix}${taskId}`;

    if (!options.keepBranches) {
      const branches = await this.listBranches(`refs/heads/${subtaskPrefix}*`);
      for (const branch of branches) {
        try {
          await this.deleteBranch(branch);
        } catch {
          // ignore
        }
      }
    }

    if (!options.keepIntegration && !options.keepBranches) {
      if (await this.branchExists(integrationBranch)) {
        try {
          await this.deleteBranch(integrationBranch);
        } catch {
          // ignore
        }
      }
    }
  }

  async removeTaskWorktrees(taskId: string): Promise<void> {
    assertSegment('taskId', taskId);
    const taskDir = path.resolve(this.dataDir, 'worktrees', taskId);
    if (!existsSync(taskDir)) return;
    try {
      const entries = readdirSync(taskDir);
      for (const entry of entries) {
        const wt = path.join(taskDir, entry);
        try {
          await this.removeWorktree(wt, { force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    await this.pruneWorktrees();
    try {
      if (existsSync(taskDir)) {
        rmSync(taskDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    } catch {
      // ignore
    }
  }

  async cleanWorktreeToCommit(
    worktree: string,
    commit: string,
    stashRef?: string,
    branch?: string,
  ): Promise<void> {
    if (stashRef) {
      await this.saveUncommitted(worktree, stashRef, 'stash dirty worktree before retry/reassign');
    }
    if (branch) {
      await this.git.run(['checkout', '-f', branch], { cwd: worktree });
    }
    await this.git.run(['reset', '--hard', commit], { cwd: worktree });
    await this.git.run(['clean', '-ffd'], { cwd: worktree });
  }

  async abortMerge(): Promise<void> {
    await this.git.run(['merge', '--abort'], { allowFail: true });
  }

  async mergeIntegrationBranch(
    integrationBranch: string,
    targetBranch: string,
    message: string,
  ): Promise<string> {
    const current = await this.currentBranch();
    if (current !== targetBranch) {
      await this.git.run(['checkout', targetBranch]);
    }
    await this.git.run([
      ...IDENTITY_ARGS,
      ...this.hookArgs(),
      'merge',
      '--no-ff',
      '-m',
      message,
      integrationBranch,
    ]);
    return this.git.text(['rev-parse', 'HEAD']);
  }

  /** Where `createWorktree` puts the worktree of `key` of a task. */
  worktreePath(taskId: string, key: string): string {
    assertSegment('taskId', taskId);
    assertSegment('key', key);
    return path.resolve(this.dataDir, 'worktrees', taskId, key);
  }

  async createWorktree(input: CreateWorktreeInput): Promise<string> {
    const worktree = this.worktreePath(input.taskId, input.key);
    if (this.platform === 'win32' && worktree.length > WIN32_MAX_WORKTREE_PATH) {
      throw new Error(
        `worktree path is too long for git on Windows (${worktree.length} characters, limit ${WIN32_MAX_WORKTREE_PATH}): ${worktree}. Set ORCHESTRA_HOME to a shorter directory (for example C:/orchestra).`,
      );
    }
    mkdirSync(path.dirname(worktree), { recursive: true });

    if (await this.branchExists(input.branch)) {
      await this.git.run([...this.hookArgs(), 'worktree', 'add', worktree, input.branch]);
    } else {
      await this.git.run([
        ...this.hookArgs(),
        'worktree',
        'add',
        '-b',
        input.branch,
        worktree,
        input.startPoint,
      ]);
    }
    await this.excludeOrchestraFiles(worktree);
    return worktree;
  }

  /**
   * Commits everything in the worktree; null when there was nothing to commit. A merge in progress
   * (`beginMerge`) is always concluded, even when its resolution leaves the tree as it was.
   */
  async commitAll(worktree: string, message: string): Promise<string | null> {
    await this.git.run(['add', '-A'], { cwd: worktree });
    // Exit 0 = nothing staged, 1 = staged changes; anything else is a real failure.
    const staged = await this.git.run(['diff', '--cached', '--quiet'], { cwd: worktree, allowFail: true });
    if (staged.code !== 0 && staged.code !== 1)
      throw new Error(`git diff --cached failed (exit ${staged.code}): ${staged.stderr}`);
    if (staged.code === 0) {
      const merging = await this.git.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
        cwd: worktree,
        allowFail: true,
      });
      if (merging.code !== 0) return null;
    }
    await this.git.run([...IDENTITY_ARGS, ...this.hookArgs(), 'commit', '-m', message], { cwd: worktree });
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
      await this.git.run(
        [...IDENTITY_ARGS, ...this.hookArgs(), 'merge', '--no-ff', '-m', message, sourceBranch],
        {
          cwd: worktree,
        },
      );
    } catch (error) {
      await this.git.run(['merge', '--abort'], { cwd: worktree, allowFail: true });
      throw error;
    }
    return this.git.text(['rev-parse', 'HEAD'], { cwd: worktree });
  }

  /**
   * Starts merging `ref` into the worktree's branch without committing (`--no-ff --no-commit`), leaving the
   * conflicts in the files for someone to resolve; the next commit in the worktree concludes the merge.
   * Returns the commit merged and the conflicted paths (empty when it merged cleanly).
   */
  async beginMerge(worktree: string, ref: string): Promise<{ commit: string; conflicts: string[] }> {
    const commit = await this.git.text(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: worktree });
    const result = await this.git.run(
      [...IDENTITY_ARGS, ...this.hookArgs(), 'merge', '--no-ff', '--no-commit', commit],
      { cwd: worktree, allowFail: true },
    );
    const { stdout } = await this.git.run(['diff', '--name-only', '-z', '--diff-filter=U'], {
      cwd: worktree,
    });
    const conflicts = splitNul(stdout);
    // Exit 1 with conflicts is the expected outcome; anything else that left no merge in progress is an error.
    if (result.code !== 0 && conflicts.length === 0) {
      throw new GitError(['merge', '--no-ff', '--no-commit', commit], worktree, result.code, result.stderr);
    }
    return { commit, conflicts };
  }

  /** True while a merge is in progress in the worktree (`MERGE_HEAD` exists). */
  async mergeInProgress(worktree: string): Promise<boolean> {
    const result = await this.git.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd: worktree,
      allowFail: true,
    });
    return result.code === 0;
  }

  /**
   * The paths of a begun merge whose working-tree file still holds a conflict marker line (`<<<<<<< `,
   * `>>>>>>> ` or the diff3 `||||||| `), among `paths` and the paths the index still lists as unmerged. A lone
   * `=======` line is not counted: it is also a legitimate line (a Markdown heading underline).
   */
  async unresolvedConflicts(worktree: string, paths: readonly string[]): Promise<string[]> {
    const { stdout } = await this.git.run(['diff', '--name-only', '-z', '--diff-filter=U'], {
      cwd: worktree,
    });
    const candidates = [...new Set([...paths, ...splitNul(stdout)])];
    return candidates.filter((p) => {
      const file = path.join(worktree, p);
      if (!isStrictlyInside(worktree, file) || !existsSync(file) || !statSync(file).isFile()) return false;
      return CONFLICT_MARKER_RE.test(readFileSync(file, 'utf8'));
    });
  }

  /** Ends a merge left in progress, putting the worktree back to HEAD. No-op without one. */
  private async abortLeftoverMerge(worktree: string): Promise<void> {
    if (!(await this.mergeInProgress(worktree))) return;
    await this.git.run(['merge', '--abort'], { cwd: worktree, allowFail: true });
    if (await this.mergeInProgress(worktree)) {
      await this.git.run(['reset', '-q', '--merge'], { cwd: worktree, allowFail: true });
    }
    if (await this.mergeInProgress(worktree)) {
      await this.git.run(['reset', '-q', '--hard', 'HEAD'], { cwd: worktree });
    }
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
    // Only a busy-handle failure on a directory we own may be deleted by hand; anything else (including
    // git refusing to remove the main repo) must surface untouched.
    const root = this.worktreesRoot();
    if (!BUSY_RE.test(result.stderr) || !isStrictlyInside(root, worktree)) {
      throw new GitError(args, this.repoPath, result.code, result.stderr);
    }
    rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await this.pruneWorktrees();
  }

  async pruneWorktrees(): Promise<void> {
    await this.git.run(['worktree', 'prune']);
  }

  /**
   * Saves the tracked and untracked changes of a worktree (spec 13, agent crash) as a commit on top of its
   * HEAD, points `ref` (under `refs/orchestra/`) at it and resets the worktree to HEAD. Returns the commit,
   * or null when the worktree was clean. Not `git stash`: `refs/stash` is shared by every worktree, so the
   * user's own stash list would fill up. Ignored files (the ORCHESTRA_* ones) are neither saved nor removed.
   */
  async saveUncommitted(worktree: string, ref: string, message: string): Promise<string | null> {
    if (!ref.startsWith(SAVE_REF_PREFIX))
      throw new Error(`refusing to write ${ref} outside ${SAVE_REF_PREFIX}`);
    const tmp = path.join(this.dataDir, 'tmp');
    mkdirSync(tmp, { recursive: true });
    // A private index, so that nothing touches the worktree's own index before the reset below.
    const index = path.join(tmp, `index-${process.pid}-${randomUUID()}`);
    const withIndex = { cwd: worktree, env: { GIT_INDEX_FILE: index } };
    try {
      await this.git.run(['read-tree', 'HEAD'], withIndex);
      await this.git.run(['add', '-A'], withIndex);
      const tree = await this.git.text(['write-tree'], withIndex);
      if (tree === (await this.git.text(['rev-parse', 'HEAD^{tree}'], { cwd: worktree }))) {
        // Nothing to keep, but a merge begun for the run must not outlive it (the reset below would end it).
        await this.abortLeftoverMerge(worktree);
        return null;
      }
      const commit = await this.git.text(
        [...IDENTITY_ARGS, 'commit-tree', tree, '-p', 'HEAD', '-m', message],
        { cwd: worktree },
      );
      await this.git.run(['update-ref', ref, commit], { cwd: worktree });
      try {
        await this.git.run(['reset', '-q', '--hard', 'HEAD'], { cwd: worktree });
        await this.git.run(['clean', '-q', '-f', '-d'], { cwd: worktree });
      } catch (error) {
        throw new WorktreeResetError(worktree, { ref, commit }, error);
      }
      return commit;
    } finally {
      rmSync(index, { force: true });
    }
  }

  /** The commit a worktree's HEAD is at. */
  worktreeHead(worktree: string): Promise<string> {
    return this.git.text(['rev-parse', 'HEAD'], { cwd: worktree });
  }

  /** The best common ancestor of two refs; `cwd` selects a linked worktree. */
  mergeBase(a: string, b: string, options: { cwd?: string } = {}): Promise<string> {
    return this.git.text(['merge-base', a, b], options);
  }

  /**
   * Puts a worktree back to `expected.head` on `expected.branch` with nothing changed, undoing what a
   * read-only run did: edited and new files (nested repositories too, hence the double `-f`), staged
   * changes, commits, a switch of branch. Ignored files stay (`-x` would also delete the implementer's build
   * output); the ORCHESTRA_* files are ignored. Returns what it found, or null when the worktree was as
   * expected. Verifies the result and throws when anything is left, so that a caller never goes on with a
   * worktree that still holds the run's changes.
   */
  async discardChanges(
    worktree: string,
    expected: { branch: string; head: string },
  ): Promise<{ status: string; head: string; branch: string } | null> {
    const found = await this.worktreeState(worktree);
    const restored = (s: typeof found) =>
      s.status === '' && s.head === expected.head && s.branch === expected.branch;
    if (restored(found)) return null;
    await this.git.run(['checkout', '-q', '-f', '-B', expected.branch, expected.head], { cwd: worktree });
    await this.git.run(['clean', '-q', '-f', '-f', '-d'], { cwd: worktree });
    const after = await this.worktreeState(worktree);
    if (!restored(after)) {
      throw new Error(
        `could not restore ${worktree}: status ${JSON.stringify(after.status)}, head ${after.head}, branch ${after.branch}`,
      );
    }
    return found;
  }

  private async worktreeState(worktree: string): Promise<{ status: string; head: string; branch: string }> {
    const status = (await this.git.run(['status', '--porcelain=v1'], { cwd: worktree })).stdout.trim();
    const head = await this.worktreeHead(worktree);
    const branch = (
      await this.git.run(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: worktree, allowFail: true })
    ).stdout.trim();
    return { status, head, branch };
  }

  /**
   * HEAD and porcelain status of the main repo. Entries inside `.orchestra/` are left out: that directory
   * is Orchestra's own (repo config, core.lock; spec section 6) and the user may edit the config mid-task.
   */
  async statusSnapshot(): Promise<StatusSnapshot> {
    // Optional locks off: a read-only status must not fight the user's own git for index.lock.
    const env = { GIT_OPTIONAL_LOCKS: '0' };
    const head = await this.git.run(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
    const status = await this.git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { env });
    return { head: head.stdout.trim(), status: withoutOrchestraDir(status.stdout) };
  }

  async mainRepoUnchanged(before: StatusSnapshot): Promise<boolean> {
    const now = await this.statusSnapshot();
    return now.head === before.head && now.status === before.status;
  }

  /**
   * Paths that changed in the main repo since `before`: the files of commits made after it (when HEAD
   * moved) plus the paths whose porcelain status differs from the one in `before`. Sorted, de-duplicated,
   * `.orchestra/` left out. A file that was already dirty at `before` and was edited again is not listed
   * (its status code is the same).
   */
  async changedSince(before: StatusSnapshot): Promise<string[]> {
    const now = await this.statusSnapshot();
    const changed = new Set<string>();
    if (now.head !== before.head && now.head !== '') {
      // Without a first commit at `before`, every file of the new HEAD is new.
      const args =
        before.head === ''
          ? ['ls-tree', '-r', '--name-only', '-z', now.head]
          : ['diff', '--name-only', '-z', before.head, now.head];
      const diff = await this.git.run(args, { allowFail: true });
      for (const file of splitNul(diff.stdout)) changed.add(file);
    }
    const was = statusEntries(before.status);
    const is = statusEntries(now.status);
    for (const [file, xy] of is) if (was.get(file) !== xy) changed.add(file);
    for (const file of was.keys()) if (!is.has(file)) changed.add(file);
    return [...changed].filter((file) => !file.startsWith(ORCHESTRA_DIR)).sort();
  }

  private worktreesRoot(): string {
    return path.resolve(this.dataDir, 'worktrees');
  }

  // An empty hooks dir switches every user hook off (post-checkout included, which --no-verify cannot do)
  // so Orchestra's own mutating git operations never depend on the user's hooks.
  private hookArgs(): string[] {
    const dir = path.join(this.dataDir, 'empty-hooks');
    mkdirSync(dir, { recursive: true });
    return ['-c', `core.hooksPath=${dir}`];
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
