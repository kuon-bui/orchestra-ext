import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export class PathOutsideRootError extends Error {
  readonly path: string;

  constructor(p: string, reason: string) {
    super(`${reason}: ${p}`);
    this.name = 'PathOutsideRootError';
    this.path = p;
  }
}

export type EnsureInsideOptions = {
  /** Accept `p` resolving to the root itself (a terminal cwd); file reads/writes leave this off. */
  allowRoot?: boolean;
  platform?: NodeJS.Platform;
};

function isMissing(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Resolves `p` to a real path and throws `PathOutsideRootError` unless it lies inside `root`.
 *
 * Symlinks and junctions are followed by taking the realpath of the nearest ancestor that exists and
 * re-appending the missing tail, so a link inside the root that points outside is rejected, as is a
 * dangling link (writing through it would create its target, wherever that is). Callers must do their
 * I/O on the returned path, not on `p`. Comparison is case-insensitive on Windows.
 */
export function ensureInside(root: string, p: string, options: EnsureInsideOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (p.includes('\0')) throw new PathOutsideRootError(p, 'path contains a NUL byte');
  if (!path.isAbsolute(p)) throw new PathOutsideRootError(p, 'path is not absolute');

  const realRoot = realpathSync.native(root);
  let existing = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch (e) {
      if (!isMissing(e)) throw e;
      const parent = path.dirname(existing);
      if (parent === existing) throw new PathOutsideRootError(p, 'path has no existing ancestor');
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
  let realExisting: string;
  try {
    realExisting = realpathSync.native(existing);
  } catch (e) {
    if (isMissing(e)) throw new PathOutsideRootError(p, 'path goes through a dangling link');
    throw e;
  }
  const resolved = path.join(realExisting, ...tail);

  const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
  const rel = path.relative(fold(realRoot), fold(resolved));
  const isRoot = rel === '';
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (outside || (isRoot && !options.allowRoot)) {
    throw new PathOutsideRootError(p, 'path is outside the worktree');
  }
  return resolved;
}
