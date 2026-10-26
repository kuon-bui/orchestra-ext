import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureInside, PathOutsideRootError } from './path-guard.ts';

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-guard-')));
  root = path.join(base, 'worktree');
  outside = path.join(base, 'outside');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(outside);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

// Directory link that needs no privilege on Windows (junction); skips if the OS refuses anyway.
function linkDir(target: string, link: string, skip: () => void): void {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') skip();
    throw e;
  }
}

function fileSymlink(target: string, link: string, skip: () => void): void {
  try {
    symlinkSync(target, link, 'file');
  } catch (e) {
    // Windows without Developer Mode / admin cannot create file symlinks.
    if ((e as NodeJS.ErrnoException).code === 'EPERM') skip();
    throw e;
  }
}

describe('ensureInside', () => {
  it('accepts existing and not-yet-existing files inside the root', () => {
    writeFileSync(path.join(root, 'src', 'a.txt'), 'a');
    expect(ensureInside(root, path.join(root, 'src', 'a.txt'))).toBe(path.join(root, 'src', 'a.txt'));
    expect(ensureInside(root, path.join(root, 'new', 'dir', 'b.txt'))).toBe(
      path.join(root, 'new', 'dir', 'b.txt'),
    );
  });

  it('normalises . and .. segments that stay inside', () => {
    expect(ensureInside(root, path.join(root, 'src', '..', 'src', '.', 'c.txt'))).toBe(
      path.join(root, 'src', 'c.txt'),
    );
  });

  it.each([
    ['relative', () => 'src/a.txt'],
    ['parent escape', () => path.join(root, '..', 'outside', 'x.txt')],
    ['sibling with the root as prefix', () => `${root}-evil${path.sep}x.txt`],
    ['absolute outside', () => path.join(outside, 'x.txt')],
    ['the root itself', () => root],
    ['NUL byte', () => path.join(root, 'a\0b')],
  ])('rejects %s', (_name, p) => {
    expect(() => ensureInside(root, p())).toThrow(PathOutsideRootError);
  });

  it('accepts the root itself with allowRoot', () => {
    expect(ensureInside(root, root, { allowRoot: true })).toBe(root);
  });

  it('rejects a directory link inside the root that points outside', (ctx) => {
    linkDir(outside, path.join(root, 'link'), () => ctx.skip());
    expect(() => ensureInside(root, path.join(root, 'link', 'x.txt'))).toThrow(/outside the worktree/);
    expect(() => ensureInside(root, path.join(root, 'link', 'deeper', 'x.txt'))).toThrow(
      PathOutsideRootError,
    );
  });

  it('rejects a path through a dangling directory link (writing would create its target)', (ctx) => {
    linkDir(path.join(outside, 'not-yet'), path.join(root, 'dangling'), () => ctx.skip());
    expect(() => ensureInside(root, path.join(root, 'dangling', 'x.txt'))).toThrow(/dangling link/);
  });

  it('accepts a link that stays inside the root, returning the real target', (ctx) => {
    linkDir(path.join(root, 'src'), path.join(root, 'alias'), () => ctx.skip());
    expect(ensureInside(root, path.join(root, 'alias', 'x.txt'))).toBe(path.join(root, 'src', 'x.txt'));
  });

  it('rejects a file symlink pointing outside, and a dangling one', (ctx) => {
    writeFileSync(path.join(outside, 'secret.txt'), 's');
    fileSymlink(path.join(outside, 'secret.txt'), path.join(root, 'secret.txt'), () => ctx.skip());
    expect(() => ensureInside(root, path.join(root, 'secret.txt'))).toThrow(/outside the worktree/);

    fileSymlink(path.join(outside, 'not-yet.txt'), path.join(root, 'dangling.txt'), () => ctx.skip());
    expect(() => ensureInside(root, path.join(root, 'dangling.txt'))).toThrow(/dangling link/);
  });

  it('works when the root itself is reached through a link', (ctx) => {
    const linkedRoot = path.join(base, 'linked-root');
    linkDir(root, linkedRoot, () => ctx.skip());
    expect(ensureInside(linkedRoot, path.join(root, 'src', 'a.txt'))).toBe(path.join(root, 'src', 'a.txt'));
    expect(ensureInside(root, path.join(linkedRoot, 'src', 'a.txt'))).toBe(path.join(root, 'src', 'a.txt'));
  });

  it.runIf(process.platform === 'win32')('compares case-insensitively on Windows', () => {
    const upper = path.join(root.toUpperCase(), 'src', 'a.txt');
    expect(() => ensureInside(root, upper)).not.toThrow();
    expect(() => ensureInside(root.toUpperCase(), path.join(root, 'src', 'a.txt'))).not.toThrow();
  });
});
