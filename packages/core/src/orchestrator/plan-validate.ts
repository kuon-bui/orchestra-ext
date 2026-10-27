import type { PlanV1 } from '@orchestra/protocol';
import picomatch from 'picomatch';

/** Two subtasks with no dependency path between them whose `paths` globs may touch the same files. */
export type PlanOverlap = {
  a: string;
  b: string;
  /** The distinct globs of both subtasks that intersect. */ paths: string[];
};

export type PlanSemantics = {
  /** Make the plan unusable: duplicate or unknown keys, self dependencies, cycles. */
  errors: string[];
  /** Advice only; the plan stays valid. */
  warnings: { overlaps: PlanOverlap[] };
};

const GLOB_CHARS = /[*?[\]{}()!+@]/;

function normalise(glob: string): string {
  return glob
    .replaceAll(String.fromCharCode(92), '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
}

/** The leading path segments of a glob that contain no glob characters. */
function literalPrefix(glob: string): string[] {
  const prefix: string[] = [];
  for (const segment of glob.split('/')) {
    if (GLOB_CHARS.test(segment)) break;
    prefix.push(segment);
  }
  return prefix;
}

function isSegmentPrefix(shorter: string[], longer: string[]): boolean {
  return shorter.length <= longer.length && shorter.every((segment, i) => segment === longer[i]);
}

/**
 * Whether two path globs may select a common file. Deliberately conservative (it may report an overlap
 * that does not exist, never the reverse for plain paths and directories): they intersect when they are
 * equal, when either matches the other taken as a literal path (or as its literal directory prefix), or
 * when the literal directory prefix of one contains the other's. So `src/*.ts` and `src/**\/*.js` count
 * as overlapping, `src/a/*.ts` and `src/b/*.ts` do not.
 */
function globsIntersect(rawA: string, rawB: string): boolean {
  const a = normalise(rawA);
  const b = normalise(rawB);
  if (a === b) return true;
  const prefixA = literalPrefix(a);
  const prefixB = literalPrefix(b);
  if (isSegmentPrefix(prefixA, prefixB) || isSegmentPrefix(prefixB, prefixA)) return true;
  const matchesA = picomatch(a, { dot: true });
  const matchesB = picomatch(b, { dot: true });
  return [b, prefixB.join('/')].some((s) => matchesA(s)) || [a, prefixA.join('/')].some((s) => matchesB(s));
}

/** Every cycle the depth-first walk meets, each as `S1 -> S2 -> S1` (a cycle is reported once per back edge). */
function findCycles(deps: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const done = new Set<string>();
  const stack: string[] = [];
  const visit = (key: string): void => {
    const at = stack.indexOf(key);
    if (at !== -1) {
      cycles.push([...stack.slice(at), key]);
      return;
    }
    if (done.has(key)) return;
    stack.push(key);
    for (const dep of deps.get(key) ?? []) visit(dep);
    stack.pop();
    done.add(key);
  };
  for (const key of deps.keys()) visit(key);
  return cycles;
}

/** Everything `key` depends on, directly or not. */
function ancestorsOf(key: string, deps: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const pending = [...(deps.get(key) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    pending.push(...(deps.get(next) ?? []));
  }
  return seen;
}

function findOverlaps(plan: PlanV1, deps: Map<string, string[]>): PlanOverlap[] {
  const ancestors = new Map([...deps.keys()].map((key) => [key, ancestorsOf(key, deps)]));
  const overlaps: PlanOverlap[] = [];
  const { subtasks } = plan;
  for (let i = 0; i < subtasks.length; i++) {
    for (let j = i + 1; j < subtasks.length; j++) {
      const a = subtasks[i];
      const b = subtasks[j];
      if (!a || !b || a.key === b.key) continue;
      if (ancestors.get(a.key)?.has(b.key) || ancestors.get(b.key)?.has(a.key)) continue;
      const touched = new Set<string>();
      for (const pa of a.paths) {
        for (const pb of b.paths) {
          if (!globsIntersect(pa, pb)) continue;
          touched.add(pa);
          touched.add(pb);
        }
      }
      if (touched.size > 0) overlaps.push({ a: a.key, b: b.key, paths: [...touched].sort() });
    }
  }
  return overlaps;
}

/**
 * Checks what the JSON schema cannot: the dependency graph (duplicate keys, unknown and self dependencies,
 * cycles) and, as warnings, subtasks that could run in parallel yet declare overlapping paths.
 */
export function validatePlanSemantics(plan: PlanV1): PlanSemantics {
  const errors: string[] = [];
  const known = new Set<string>();
  for (const s of plan.subtasks) {
    if (known.has(s.key)) errors.push(`duplicate subtask key ${s.key}`);
    known.add(s.key);
  }
  // Only real edges: a self or unknown dependency is already an error and would confuse the walks below.
  const deps = new Map<string, string[]>();
  for (const s of plan.subtasks) {
    const edges = deps.get(s.key) ?? [];
    for (const d of new Set(s.dependsOn)) {
      if (d === s.key) errors.push(`${s.key} depends on itself`);
      else if (!known.has(d)) errors.push(`${s.key} depends on unknown subtask ${d}`);
      else if (!edges.includes(d)) edges.push(d);
    }
    deps.set(s.key, edges);
  }
  for (const cycle of findCycles(deps)) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);
  return { errors, warnings: { overlaps: findOverlaps(plan, deps) } };
}
