import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempRepo, type TempRepo } from '../../test/helpers/temp-repo.ts';
import { GitCli, GitError, type GitResult, type GitRunOptions } from './git.ts';
import {
  WIN32_MAX_WORKTREE_PATH,
  WORKTREE_EXCLUDES,
  WorkspaceManager,
  WorktreeResetError,
} from './workspace-manager.ts';

vi.setConfig({ testTimeout: 30_000 });

let repo: TempRepo;
let dataDir: string;
let wm: WorkspaceManager;

function setup(name?: string): void {
  repo = createTempRepo({ name });
  dataDir = path.join(path.dirname(repo.path), 'data dir');
  wm = new WorkspaceManager({ repoPath: repo.path, dataDir, sleep: async () => {} });
}

beforeEach(() => setup());

afterEach(() => {
  repo.cleanup();
});

async function worktree(key: string, branch = `orchestra/T1-${key}`): Promise<string> {
  return wm.createWorktree({ taskId: 'T1', key, branch, startPoint: 'main' });
}

/** Paths git lists as worktrees (forward slashes). Match on these, not on the raw output: the temp dir name is random and may contain the key. */
function registeredWorktrees(): string[] {
  return repo
    .git(['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

function isRegistered(key: string): boolean {
  return registeredWorktrees().some((p) => p.endsWith(`/worktrees/T1/${key}`));
}

function write(dir: string, rel: string, content: string): void {
  mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
}

describe('branches', () => {
  it('reports HEAD, creates and deletes branches', async () => {
    const head = await wm.headCommit();
    expect(head).toBe(repo.git(['rev-parse', 'HEAD']));
    expect(await wm.branchExists('feature')).toBe(false);
    await wm.createBranch('feature', head);
    expect(await wm.branchExists('feature')).toBe(true);
    await wm.deleteBranch('feature');
    expect(await wm.branchExists('feature')).toBe(false);
  });

  it('rejects creating a branch that exists', async () => {
    await wm.createBranch('feature', 'main');
    await expect(wm.createBranch('feature', 'main')).rejects.toBeInstanceOf(GitError);
  });
});

describe('worktrees', () => {
  it('creates a worktree under dataDir/worktrees/<task>/<key> and its branch', async () => {
    const dir = await worktree('k1');
    expect(dir).toBe(path.resolve(dataDir, 'worktrees', 'T1', 'k1'));
    expect(existsSync(path.join(dir, 'README.md'))).toBe(true);
    expect(repo.git(['branch', '--show-current'], dir)).toBe('orchestra/T1-k1');
    expect(repo.git(['rev-parse', 'HEAD'], dir)).toBe(await wm.headCommit());
  });

  it('allows the plan and integration keys', async () => {
    expect(await worktree('plan')).toBe(path.resolve(dataDir, 'worktrees', 'T1', 'plan'));
    expect(await worktree('integration')).toBe(path.resolve(dataDir, 'worktrees', 'T1', 'integration'));
  });

  describe('Windows path length', () => {
    // Pads dataDir so the worktree path <dataDir>/worktrees/T1/k has exactly `length` characters.
    function dataDirFor(length: number): string {
      const base = path.join(path.dirname(repo.path), 'd');
      const pad = length - path.resolve(base, 'p', 'worktrees', 'T1', 'k').length + 1;
      return path.join(base, 'p'.repeat(pad));
    }

    it('refuses a too-long worktree path before running git, naming path, length, limit and the fix', async () => {
      const long = dataDirFor(WIN32_MAX_WORKTREE_PATH + 1);
      const win = new WorkspaceManager({ repoPath: repo.path, dataDir: long, platform: 'win32' });
      const error = await win
        .createWorktree({ taskId: 'T1', key: 'k', branch: 'b', startPoint: 'main' })
        .then(
          () => new Error('did not throw'),
          (e: unknown) => e as Error,
        );
      expect(error).toBeInstanceOf(Error);
      const wanted = path.resolve(long, 'worktrees', 'T1', 'k');
      expect(error.message).toContain(wanted);
      expect(error.message).toContain(String(WIN32_MAX_WORKTREE_PATH + 1));
      expect(error.message).toContain(String(WIN32_MAX_WORKTREE_PATH));
      expect(error.message).toContain('ORCHESTRA_HOME');
      expect(existsSync(long)).toBe(false);
      expect(await win.branchExists('b')).toBe(false);
    });

    it.skipIf(process.platform !== 'win32')('accepts the longest path real git accepts', async () => {
      const edge = new WorkspaceManager({
        repoPath: repo.path,
        dataDir: dataDirFor(WIN32_MAX_WORKTREE_PATH),
        sleep: async () => {},
      });
      const dir = await edge.createWorktree({ taskId: 'T1', key: 'k', branch: 'b', startPoint: 'main' });
      expect(dir.length).toBe(WIN32_MAX_WORKTREE_PATH);
      expect(existsSync(path.join(dir, 'README.md'))).toBe(true);
    });

    it('does not apply the limit on other platforms', async () => {
      const px = new WorkspaceManager({
        repoPath: repo.path,
        dataDir: dataDirFor(WIN32_MAX_WORKTREE_PATH + 1),
        platform: 'linux',
        git: new GitCli({ cwd: repo.path }),
      });
      const error = await px.createWorktree({ taskId: 'T1', key: 'k', branch: 'b', startPoint: 'main' }).then(
        () => new Error('did not throw'),
        (e: unknown) => e as Error,
      );
      expect(error instanceof Error ? error.message : '').not.toContain('ORCHESTRA_HOME');
    });
  });

  it('reuses an existing branch and ignores startPoint', async () => {
    repo.write('later.txt', 'x');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'later']);
    await wm.createBranch('existing', 'HEAD~1');
    const dir = await wm.createWorktree({ taskId: 'T1', key: 'k1', branch: 'existing', startPoint: 'main' });
    expect(existsSync(path.join(dir, 'later.txt'))).toBe(false);
  });

  it('rejects keys and task ids that could escape the worktree root', async () => {
    for (const key of ['..', '../x', 'a/b', 'a\\b', '', '.hidden']) {
      await expect(wm.createWorktree({ taskId: 'T1', key, branch: 'b', startPoint: 'main' })).rejects.toThrow(
        /invalid key/,
      );
    }
    await expect(
      wm.createWorktree({ taskId: '../T', key: 'k', branch: 'b', startPoint: 'main' }),
    ).rejects.toThrow(/invalid taskId/);
  });

  it('commits, diffs and removes a worktree', async () => {
    const base = await wm.headCommit();
    const dir = await worktree('k1');
    write(dir, 'new.txt', 'hello\n');
    write(dir, 'README.md', '# changed\n');

    const sha = await wm.commitAll(dir, '[orchestra] k1: demo (mock)');
    expect(sha).toBe(repo.git(['rev-parse', 'orchestra/T1-k1']));
    expect(repo.git(['log', '-1', '--format=%an <%ae>|%s'], dir)).toBe(
      'Orchestra <orchestra@localhost>|[orchestra] k1: demo (mock)',
    );

    const patch = await wm.diff(base, 'orchestra/T1-k1');
    expect(patch).toContain('+++ b/new.txt');
    expect(patch).toContain('+# changed');
    expect(await wm.diffNameStatus(base, 'orchestra/T1-k1')).toEqual([
      { status: 'M', path: 'README.md' },
      { status: 'A', path: 'new.txt' },
    ]);
    expect(await wm.diff(base, 'orchestra/T1-k1', { cwd: dir })).toBe(patch);

    await wm.removeWorktree(dir);
    expect(existsSync(dir)).toBe(false);
    expect(isRegistered('k1')).toBe(false);
    expect(await wm.branchExists('orchestra/T1-k1')).toBe(true);
  });

  it('returns null when there is nothing to commit', async () => {
    const dir = await worktree('k1');
    const before = repo.git(['rev-parse', 'HEAD'], dir);
    expect(await wm.commitAll(dir, 'noop')).toBeNull();
    expect(repo.git(['rev-parse', 'HEAD'], dir)).toBe(before);
  });

  it('commits regardless of the user git identity and signing config', async () => {
    repo.git(['config', 'user.useConfigOnly', 'true']);
    repo.git(['config', '--unset', 'user.name']);
    repo.git(['config', '--unset', 'user.email']);
    repo.git(['config', 'commit.gpgsign', 'true']);
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'a');
    expect(await wm.commitAll(dir, 'msg')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('removes a dirty worktree only with force', async () => {
    const dir = await worktree('k1');
    write(dir, 'dirty.txt', 'x');
    await expect(wm.removeWorktree(dir)).rejects.toBeInstanceOf(GitError);
    expect(existsSync(dir)).toBe(true);
    await wm.removeWorktree(dir, { force: true });
    expect(existsSync(dir)).toBe(false);
  });

  it('removes a worktree that holds only excluded Orchestra files without force', async () => {
    const dir = await worktree('k1');
    for (const name of WORKTREE_EXCLUDES) write(dir, name, 'x');
    await wm.removeWorktree(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it('prunes registrations whose directory vanished', async () => {
    const dir = await worktree('k1');
    const { rmSync } = await import('node:fs');
    rmSync(dir, { recursive: true, force: true });
    expect(isRegistered('k1')).toBe(true);
    await wm.pruneWorktrees();
    expect(isRegistered('k1')).toBe(false);
  });

  it('works when the repo and data dir paths contain spaces', async () => {
    repo.cleanup();
    setup('my repo');
    const base = await wm.headCommit();
    const dir = await worktree('k1');
    expect(dir).toContain('data dir');
    write(dir, 'file with space.txt', 'x');
    await wm.commitAll(dir, 'spaces');
    expect(await wm.diffNameStatus(base, 'orchestra/T1-k1')).toEqual([
      { status: 'A', path: 'file with space.txt' },
    ]);
    await wm.removeWorktree(dir);
  });

  it('reports non-ASCII paths verbatim', async () => {
    const base = await wm.headCommit();
    const dir = await worktree('k1');
    write(dir, 'tệp-é.txt', 'x');
    await wm.commitAll(dir, 'unicode');
    expect(await wm.diffNameStatus(base, 'orchestra/T1-k1')).toEqual([{ status: 'A', path: 'tệp-é.txt' }]);
  });
});

describe('excluded files', () => {
  it('WORKTREE_EXCLUDES contains .claude/settings.local.json', () => {
    expect(WORKTREE_EXCLUDES).toContain('.claude/settings.local.json');
  });

  it('never commits the Orchestra files', async () => {
    const dir = await worktree('k1');
    for (const name of WORKTREE_EXCLUDES) write(dir, name, 'secret');
    expect(await wm.commitAll(dir, 'only excluded')).toBeNull();

    write(dir, 'real.txt', 'real');
    await wm.commitAll(dir, 'real');
    const tracked = repo.git(['ls-tree', '-r', '--name-only', 'orchestra/T1-k1']).split('\n');
    expect(tracked).toContain('real.txt');
    for (const name of WORKTREE_EXCLUDES) expect(tracked).not.toContain(name);
  });

  it('writes each name once even across several worktrees', async () => {
    await worktree('k1');
    await worktree('k2');
    const exclude = readFileSync(path.join(repo.path, '.git', 'info', 'exclude'), 'utf8');
    for (const name of WORKTREE_EXCLUDES) {
      expect(exclude.split(/\r?\n/).filter((line) => line === name)).toHaveLength(1);
    }
  });

  it('keeps the user exclude entries and fixes a missing trailing newline', async () => {
    const excludeFile = path.join(repo.path, '.git', 'info', 'exclude');
    writeFileSync(excludeFile, '*.log');
    await worktree('k1');
    const lines = readFileSync(excludeFile, 'utf8').split('\n');
    expect(lines).toContain('*.log');
    expect(lines).toContain('ORCHESTRA_TASK.md');
  });

  it('resolves info/exclude of a linked worktree to the repo-wide file', async () => {
    const dir = await worktree('k1');
    const raw = repo.git(['rev-parse', '--git-path', 'info/exclude'], dir);
    expect(path.resolve(dir, raw).toLowerCase()).toBe(
      path.join(repo.path, '.git', 'info', 'exclude').toLowerCase(),
    );
  });
});

describe('merging', () => {
  async function branchWith(key: string, file: string, content: string): Promise<string> {
    const dir = await worktree(key);
    write(dir, file, content);
    await wm.commitAll(dir, `work ${key}`);
    return `orchestra/T1-${key}`;
  }

  it('reports a clean merge with the resulting tree', async () => {
    const integration = 'orchestra/T1';
    await wm.createBranch(integration, 'main');
    const source = await branchWith('k1', 'a.txt', 'a');
    const result = await wm.checkMerge(integration, source);
    expect(result.clean).toBe(true);
    if (result.clean) expect(result.tree).toBe(repo.git(['rev-parse', `${source}^{tree}`]));
  });

  it('lists conflicting paths', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const source = await branchWith('k1', 'a.txt', 'two\n');
    await branchWith('k2', 'b.txt', 'fine\n');
    const result = await wm.checkMerge(integration, source);
    expect(result).toEqual({ clean: false, conflicts: ['a.txt'] });
  });

  it('lists conflicting paths with spaces and non-ASCII characters', async () => {
    const integration = await branchWith('int', 'sp ace é.txt', 'one\n');
    const source = await branchWith('k1', 'sp ace é.txt', 'two\n');
    expect(await wm.checkMerge(integration, source)).toEqual({ clean: false, conflicts: ['sp ace é.txt'] });
  });

  it('throws on an unknown ref instead of reporting a conflict', async () => {
    await expect(wm.checkMerge('main', 'no-such-branch')).rejects.toBeInstanceOf(GitError);
  });

  it('mergeNoFf creates a merge commit with two parents', async () => {
    const integration = await worktree('integration', 'orchestra/T1');
    const source = await branchWith('k1', 'a.txt', 'a');
    const before = repo.git(['rev-parse', 'HEAD'], integration);

    const sha = await wm.mergeNoFf(integration, source, '[orchestra] merge k1');
    expect(repo.git(['rev-parse', 'HEAD'], integration)).toBe(sha);
    expect(repo.git(['rev-list', '--parents', '-n', '1', sha]).split(' ')).toEqual([
      sha,
      before,
      repo.git(['rev-parse', source]),
    ]);
    expect(repo.git(['log', '-1', '--format=%s|%an', sha])).toBe('[orchestra] merge k1|Orchestra');
    expect(existsSync(path.join(integration, 'a.txt'))).toBe(true);
  });

  it('mergeNoFf aborts and rethrows on conflict, leaving the worktree clean', async () => {
    const integration = await worktree('integration', 'orchestra/T1');
    write(integration, 'a.txt', 'one\n');
    await wm.commitAll(integration, 'int');
    const source = await branchWith('k1', 'a.txt', 'two\n');
    const before = repo.git(['rev-parse', 'HEAD'], integration);

    await expect(wm.mergeNoFf(integration, source, 'merge')).rejects.toBeInstanceOf(GitError);
    expect(repo.git(['rev-parse', 'HEAD'], integration)).toBe(before);
    expect(repo.git(['status', '--porcelain'], integration)).toBe('');
  });

  it('beginMerge leaves the conflicts to resolve and the next commit concludes the merge', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'two\n');
    write(dir, 'b.txt', 'mine\n');
    await wm.commitAll(dir, 'work k1');
    const head = repo.git(['rev-parse', 'HEAD'], dir);

    const begun = await wm.beginMerge(dir, integration);
    expect(begun).toEqual({ commit: repo.git(['rev-parse', integration]), conflicts: ['a.txt'] });
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toContain('<<<<<<<');

    write(dir, 'a.txt', 'one\ntwo\n');
    const merged = await wm.commitAll(dir, 'resolved');
    expect(repo.git(['rev-list', '--parents', '-n', '1', merged!]).split(' ')).toEqual([
      merged,
      head,
      begun.commit,
    ]);
    expect(await wm.checkMerge(integration, 'orchestra/T1-k1')).toMatchObject({ clean: true });
  });

  it('commitAll concludes a begun merge even when the resolution keeps the tree unchanged', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'two\n');
    await wm.commitAll(dir, 'work k1');
    const head = repo.git(['rev-parse', 'HEAD'], dir);
    await wm.beginMerge(dir, integration);
    write(dir, 'a.txt', 'two\n');
    const merged = await wm.commitAll(dir, 'kept mine');
    expect(merged).not.toBeNull();
    expect(repo.git(['rev-list', '--parents', '-n', '1', merged!]).split(' ')).toHaveLength(3);
    expect(repo.git(['rev-parse', 'HEAD^1'], dir)).toBe(head);
    expect(await wm.commitAll(dir, 'nothing')).toBeNull();
  });

  it('reports the conflicted paths that still hold conflict markers', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'two\n');
    await wm.commitAll(dir, 'work k1');
    await wm.beginMerge(dir, integration);
    expect(await wm.mergeInProgress(dir)).toBe(true);

    // Untouched: the markers git wrote are still there (and a.txt is still unmerged in the index).
    expect(await wm.unresolvedConflicts(dir, [])).toEqual(['a.txt']);
    write(dir, 'a.txt', '<<<<<<< HEAD\r\ntwo\r\n=======\r\none\r\n>>>>>>> int\r\n');
    expect(await wm.unresolvedConflicts(dir, ['a.txt'])).toEqual(['a.txt']);
    write(dir, 'a.txt', 'one\n=======\ntwo\n');
    expect(await wm.unresolvedConflicts(dir, ['a.txt'])).toEqual([]);
  });

  it('saveUncommitted ends a merge left in progress even when there is nothing to save', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'two\n');
    await wm.commitAll(dir, 'work k1');
    const head = repo.git(['rev-parse', 'HEAD'], dir);
    await wm.beginMerge(dir, integration);
    write(dir, 'a.txt', 'two\n');

    expect(await wm.saveUncommitted(dir, 'refs/orchestra/stash/r1', 'nothing')).toBeNull();
    expect(await wm.mergeInProgress(dir)).toBe(false);
    expect(repo.git(['rev-parse', 'HEAD'], dir)).toBe(head);
    expect(repo.git(['status', '--porcelain'], dir)).toBe('');
    expect((await wm.beginMerge(dir, integration)).conflicts).toEqual(['a.txt']);
  });

  it('saveUncommitted keeps the markers of a begun merge and ends the merge', async () => {
    const integration = await branchWith('int', 'a.txt', 'one\n');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'two\n');
    await wm.commitAll(dir, 'work k1');
    await wm.beginMerge(dir, integration);
    const saved = await wm.saveUncommitted(dir, 'refs/orchestra/stash/r2', 'markers');
    expect(repo.git(['show', `${saved}:a.txt`])).toContain('<<<<<<<');
    expect(await wm.mergeInProgress(dir)).toBe(false);
  });

  it('beginMerge of a ref that merges cleanly reports no conflicts', async () => {
    const integration = await branchWith('int', 'c.txt', 'c\n');
    const dir = await worktree('k1');
    expect((await wm.beginMerge(dir, integration)).conflicts).toEqual([]);
    expect(existsSync(path.join(dir, 'c.txt'))).toBe(true);
  });

  it('beginMerge throws on an unknown ref', async () => {
    const dir = await worktree('k1');
    await expect(wm.beginMerge(dir, 'no-such-branch')).rejects.toBeInstanceOf(GitError);
  });
});

describe('readFileAtRef', () => {
  it('reads a file at a ref, including nested and spaced paths', async () => {
    repo.write('docs/my file.md', 'nested\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'docs']);
    expect(await wm.readFileAtRef('main', 'docs/my file.md')).toBe('nested\n');
    expect(await wm.readFileAtRef('main', 'docs\\my file.md')).toBe('nested\n');
    expect(await wm.readFileAtRef('main~1', 'README.md')).toBe('# temp repo\n');
    await expect(wm.readFileAtRef('main~1', 'docs/my file.md')).rejects.toBeInstanceOf(GitError);
  });
});

describe('saveUncommitted', () => {
  it('saves tracked and untracked changes under its ref, resets the worktree and keeps excluded files', async () => {
    const dir = await worktree('k1');
    const head = repo.git(['rev-parse', 'HEAD'], dir);
    write(dir, 'README.md', '# edited\n');
    write(dir, 'untracked.txt', 'u');
    write(dir, 'ORCHESTRA_RESULT.json', '{}');

    const sha = await wm.saveUncommitted(dir, 'refs/orchestra/stash/R1', 'orchestra: run crashed');
    expect(sha).toBe(repo.git(['rev-parse', 'refs/orchestra/stash/R1']));
    expect(repo.git(['rev-parse', `${sha}^`])).toBe(head);
    expect(repo.git(['show', `${sha}:untracked.txt`])).toBe('u');
    expect(repo.git(['show', `${sha}:README.md`])).toBe('# edited');
    expect(repo.git(['ls-tree', '-r', '--name-only', sha!])).not.toContain('ORCHESTRA_RESULT.json');
    expect(existsSync(path.join(dir, 'untracked.txt'))).toBe(false);
    expect(readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('# temp repo\n');
    expect(existsSync(path.join(dir, 'ORCHESTRA_RESULT.json'))).toBe(true);
    expect(repo.git(['status', '--porcelain'], dir)).toBe('');
    expect(repo.git(['rev-parse', 'HEAD'], dir)).toBe(head);
  });

  it("never touches the user's stash list", async () => {
    repo.write('mine.txt', 'user work');
    repo.git(['stash', 'push', '--include-untracked', '-m', 'user stash']);
    const userStash = repo.git(['stash', 'list']);
    const dir = await worktree('k1');
    write(dir, 'x.txt', 'x');
    expect(await wm.saveUncommitted(dir, 'refs/orchestra/stash/R2', 'crash')).not.toBeNull();
    expect(repo.git(['stash', 'list'])).toBe(userStash);
    expect(repo.git(['stash', 'list'], dir)).toBe(userStash);
  });

  it('returns null for a clean worktree and writes no ref', async () => {
    const dir = await worktree('k1');
    expect(await wm.saveUncommitted(dir, 'refs/orchestra/stash/R3', 'nothing')).toBeNull();
    expect(repo.git(['for-each-ref', 'refs/orchestra/'])).toBe('');
    expect(repo.git(['stash', 'list'])).toBe('');
  });

  it('reports the saved ref when the worktree cannot be reset afterwards', async () => {
    class FailingClean extends GitCli {
      override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
        if (args[0] === 'clean') throw new GitError(args, repo.path, 1, 'clean refused');
        return super.run(args, options);
      }
    }
    const failing = new WorkspaceManager({
      repoPath: repo.path,
      dataDir,
      git: new FailingClean({ cwd: repo.path }),
    });
    const dir = await worktree('k1');
    write(dir, 'x.txt', 'x');
    const error = await failing
      .saveUncommitted(dir, 'refs/orchestra/stash/R4', 'crash')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorktreeResetError);
    expect((error as WorktreeResetError).saved).toEqual({
      ref: 'refs/orchestra/stash/R4',
      commit: repo.git(['rev-parse', 'refs/orchestra/stash/R4']),
    });
  });

  it('refuses a ref outside refs/orchestra/', async () => {
    const dir = await worktree('k1');
    await expect(wm.saveUncommitted(dir, 'refs/heads/main', 'x')).rejects.toThrow(
      /outside refs\/orchestra\//,
    );
  });
});

describe('main repo snapshot', () => {
  it('is unchanged while work happens only in worktrees', async () => {
    const before = await wm.statusSnapshot();
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'a');
    await wm.commitAll(dir, 'in worktree');
    expect(await wm.mainRepoUnchanged(before)).toBe(true);
  });

  it('detects a modified tracked file', async () => {
    const before = await wm.statusSnapshot();
    expect(before.status).toBe('');
    writeFileSync(path.join(repo.path, 'README.md'), 'tampered\n');
    expect(await wm.mainRepoUnchanged(before)).toBe(false);
  });

  it('detects a new untracked file and a moved HEAD', async () => {
    const before = await wm.statusSnapshot();
    repo.write('new.txt', 'n');
    expect(await wm.mainRepoUnchanged(before)).toBe(false);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'move']);
    const after = await wm.statusSnapshot();
    expect(after.head).not.toBe(before.head);
    expect(after.status).toBe('');
  });

  it('ignores changes inside .orchestra/ but not anywhere else', async () => {
    repo.write('.orchestra/orchestra.config.json', '{"version":1}\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'repo config']);
    const before = await wm.statusSnapshot();
    repo.write('.orchestra/orchestra.config.json', '{"version":1,"verify":[]}\n');
    repo.write('.orchestra/core.lock', '{}');
    expect(await wm.mainRepoUnchanged(before)).toBe(true);
    writeFileSync(path.join(repo.path, 'README.md'), 'tampered\n');
    expect(await wm.mainRepoUnchanged(before)).toBe(false);
  });

  it('keeps a rename that leaves .orchestra/', async () => {
    repo.write('.orchestra/notes.txt', 'n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'notes']);
    const before = await wm.statusSnapshot();
    repo.git(['mv', '.orchestra/notes.txt', 'notes.txt']);
    expect((await wm.statusSnapshot()).status).toContain('notes.txt');
    expect(await wm.mainRepoUnchanged(before)).toBe(false);
  });

  it('changedSince lists a modified tracked file and a new untracked file', async () => {
    const before = await wm.statusSnapshot();
    expect(await wm.changedSince(before)).toEqual([]);
    writeFileSync(path.join(repo.path, 'README.md'), 'tampered\n');
    repo.write('sub/new.txt', 'n');
    repo.write('.orchestra/core.lock', '{}');
    expect(await wm.changedSince(before)).toEqual(['README.md', 'sub/new.txt']);
  });

  it('changedSince lists files of a new commit', async () => {
    const before = await wm.statusSnapshot();
    repo.write('committed.txt', 'c');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'move']);
    repo.write('dirty.txt', 'd');
    expect(await wm.changedSince(before)).toEqual(['committed.txt', 'dirty.txt']);
  });

  it('changedSince lists both paths of a rename and skips what was already dirty', async () => {
    repo.write('dirty-before.txt', 'x');
    const before = await wm.statusSnapshot();
    repo.git(['mv', 'README.md', 'MOVED.md']);
    expect(await wm.changedSince(before)).toEqual(['MOVED.md', 'README.md']);
  });

  it('returns an empty head for a repo without commits', async () => {
    repo.cleanup();
    repo = createTempRepo();
    repo.git(['update-ref', '-d', 'refs/heads/main']);
    wm = new WorkspaceManager({ repoPath: repo.path, dataDir, sleep: async () => {} });
    expect((await wm.statusSnapshot()).head).toBe('');
  });
});

describe('user hooks', () => {
  function installFailingHooks(): void {
    for (const name of ['pre-commit', 'commit-msg', 'pre-merge-commit', 'post-checkout']) {
      const file = path.join(repo.path, '.git', 'hooks', name);
      writeFileSync(file, '#!/bin/sh\necho "hook $0 ran" >&2\nexit 1\n', { mode: 0o755 });
    }
  }

  it('does not let failing user hooks break createWorktree, commitAll or mergeNoFf', async () => {
    installFailingHooks();
    // Precondition: the hooks really are live for a plain git invocation.
    repo.write('probe.txt', 'p');
    repo.git(['add', '-A']);
    expect(() => repo.git(['commit', '-q', '-m', 'probe'])).toThrow();
    repo.git(['reset', '-q']);
    rmSync(path.join(repo.path, 'probe.txt'));

    const integration = await worktree('integration', 'orchestra/T1');
    const dir = await worktree('k1');
    write(dir, 'a.txt', 'a');
    const sha = await wm.commitAll(dir, 'with hooks');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const merged = await wm.mergeNoFf(integration, 'orchestra/T1-k1', 'merge with hooks');
    expect(repo.git(['rev-parse', 'HEAD'], integration)).toBe(merged);
  });

  it('saves uncommitted changes despite failing hooks', async () => {
    installFailingHooks();
    const dir = await worktree('k1');
    write(dir, 'u.txt', 'u');
    expect(await wm.saveUncommitted(dir, 'refs/orchestra/stash/R1', 'crash')).not.toBeNull();
  });
});

describe('removeWorktree safety', () => {
  class FakeGit extends GitCli {
    private readonly stderr: string;
    constructor(cwd: string, stderr: string) {
      super({ cwd });
      this.stderr = stderr;
    }
    override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
      if (args[0] === 'worktree' && args[1] === 'remove')
        return { stdout: '', stderr: this.stderr, code: 128 };
      return super.run(args, options);
    }
  }

  it('refuses to delete the main repo and leaves it intact', async () => {
    await expect(wm.removeWorktree(repo.path, { force: true })).rejects.toBeInstanceOf(GitError);
    expect(existsSync(path.join(repo.path, '.git'))).toBe(true);
    expect(existsSync(path.join(repo.path, 'README.md'))).toBe(true);
  });

  it('refuses a path outside the worktrees root even when git reports a busy failure', async () => {
    const outside = path.join(path.dirname(repo.path), 'outside');
    mkdirSync(outside);
    const busy = new WorkspaceManager({
      repoPath: repo.path,
      dataDir,
      git: new FakeGit(repo.path, "error: failed to delete 'x': Permission denied"),
    });
    await expect(busy.removeWorktree(outside, { force: true })).rejects.toBeInstanceOf(GitError);
    expect(existsSync(outside)).toBe(true);
    // The worktrees root itself is not "inside" itself either.
    mkdirSync(path.join(dataDir, 'worktrees'), { recursive: true });
    await expect(
      busy.removeWorktree(path.join(dataDir, 'worktrees'), { force: true }),
    ).rejects.toBeInstanceOf(GitError);
    expect(existsSync(path.join(dataDir, 'worktrees'))).toBe(true);
  });

  it('rethrows a non-busy failure for a worktree directory', async () => {
    const dir = await worktree('k1');
    const other = new WorkspaceManager({
      repoPath: repo.path,
      dataDir,
      git: new FakeGit(repo.path, 'fatal: something unrelated'),
    });
    await expect(other.removeWorktree(dir, { force: true })).rejects.toBeInstanceOf(GitError);
    expect(existsSync(dir)).toBe(true);
  });

  it('falls back to deleting a worktree directory when the failure is a busy handle', async () => {
    const dir = await worktree('k1');
    const busy = new WorkspaceManager({
      repoPath: repo.path,
      dataDir,
      git: new FakeGit(repo.path, "error: failed to delete '" + dir + "': Permission denied"),
    });
    await busy.removeWorktree(dir, { force: true });
    expect(existsSync(dir)).toBe(false);
    expect(isRegistered('k1')).toBe(false);
  });
});

describe('discardChanges', () => {
  const expectedOf = async (dir: string) => ({
    branch: 'orchestra/T1-k1',
    head: await wm.worktreeHead(dir),
  });

  it('leaves a worktree that is as expected alone, ignored orchestra files included', async () => {
    const dir = await worktree('k1');
    const expected = await expectedOf(dir);
    write(dir, 'ORCHESTRA_RESULT.json', '{}');
    write(dir, 'ORCHESTRA_DIFF.patch', '');
    expect(await wm.discardChanges(dir, expected)).toBeNull();
    expect(existsSync(path.join(dir, 'ORCHESTRA_RESULT.json'))).toBe(true);
  });

  it('reverts edits, staged changes and new files but keeps the ignored orchestra files', async () => {
    const dir = await worktree('k1');
    const expected = await expectedOf(dir);
    write(dir, 'README.md', 'tampered\n');
    write(dir, 'staged.txt', 'staged\n');
    repo.git(['add', 'staged.txt'], dir);
    mkdirSync(path.join(dir, 'new dir'));
    write(dir, 'new dir/file.txt', 'new\n');
    write(dir, 'ORCHESTRA_RESULT.json', '{}');

    const found = await wm.discardChanges(dir, expected);

    expect(found?.status).toContain('README.md');
    expect(found?.status).toContain('staged.txt');
    expect(repo.git(['status', '--porcelain'], dir)).toBe('');
    expect(readFileSync(path.join(dir, 'README.md'), 'utf8')).not.toBe('tampered\n');
    expect(existsSync(path.join(dir, 'new dir'))).toBe(false);
    expect(existsSync(path.join(dir, 'ORCHESTRA_RESULT.json'))).toBe(true);
  });

  it('resets a branch that was committed to, and returns to the branch after a switch', async () => {
    const dir = await worktree('k1');
    const expected = await expectedOf(dir);
    write(dir, 'extra.txt', 'extra\n');
    repo.git(['add', '-A'], dir);
    repo.git(['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'sneaky'], dir);
    repo.git(['checkout', '-q', '-b', 'elsewhere'], dir);

    const found = await wm.discardChanges(dir, expected);

    expect(found).toMatchObject({ branch: 'elsewhere' });
    expect(found?.head).not.toBe(expected.head);
    expect(repo.git(['branch', '--show-current'], dir)).toBe('orchestra/T1-k1');
    expect(repo.git(['rev-parse', 'HEAD'], dir)).toBe(expected.head);
    expect(repo.git(['rev-parse', 'orchestra/T1-k1'])).toBe(expected.head);
    expect(existsSync(path.join(dir, 'extra.txt'))).toBe(false);
  });

  it('removes an untracked nested repository, which a single -f would leave', async () => {
    const dir = await worktree('k1');
    const expected = await expectedOf(dir);
    mkdirSync(path.join(dir, 'nested'));
    repo.git(['init', '-q'], path.join(dir, 'nested'));
    write(dir, 'nested/file.txt', 'planted\n');

    const found = await wm.discardChanges(dir, expected);

    expect(found?.status).toContain('nested/');
    expect(existsSync(path.join(dir, 'nested'))).toBe(false);
    expect(repo.git(['status', '--porcelain'], dir)).toBe('');
  });

  it('throws instead of reporting success when something is left', async () => {
    class NoClean extends GitCli {
      override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
        if (args[0] === 'clean') return { stdout: '', stderr: '', code: 0 };
        return super.run(args, options);
      }
    }
    const dir = await worktree('k1');
    const expected = await expectedOf(dir);
    write(dir, 'planted.txt', 'x\n');
    const stuck = new WorkspaceManager({
      repoPath: repo.path,
      dataDir,
      git: new NoClean({ cwd: repo.path }),
    });
    await expect(stuck.discardChanges(dir, expected)).rejects.toThrow(/could not restore.*planted\.txt/);
  });
});

describe('mergeBase', () => {
  it('is where a branch forked, whatever the other branch gained since', async () => {
    const dir = await worktree('k1');
    const fork = await wm.worktreeHead(dir);
    repo.write('later.txt', 'later\n');
    repo.git(['add', '-A']);
    repo.git(['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'later']);
    expect(await wm.mergeBase('main', 'HEAD', { cwd: dir })).toBe(fork);
  });
});

describe('cleanWorktreeToCommit', () => {
  it('fails closed when saveUncommitted throws an error', async () => {
    const dir = await worktree('k1');
    vi.spyOn(wm, 'saveUncommitted').mockRejectedValueOnce(new Error('stash failed'));

    await expect(
      wm.cleanWorktreeToCommit(dir, 'main', 'refs/orchestra/stash/test'),
    ).rejects.toThrow('stash failed');
  });

  it('checks out target branch when specified', async () => {
    const dir = await worktree('k1');
    repo.git(['checkout', '-q', '--detach'], dir);
    expect(repo.git(['branch', '--show-current'], dir)).toBe('');

    await wm.cleanWorktreeToCommit(dir, 'main', undefined, 'orchestra/T1-k1');
    expect(repo.git(['branch', '--show-current'], dir)).toBe('orchestra/T1-k1');
  });
});

describe('abortMerge', () => {
  it('calls git merge --abort without throwing even if no merge is in progress', async () => {
    await expect(wm.abortMerge()).resolves.toBeUndefined();
  });
});
