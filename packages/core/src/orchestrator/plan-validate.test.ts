import type { PlanV1 } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { validatePlanSemantics } from './plan-validate.ts';

type Spec = { deps?: string[]; paths?: string[]; preferredModel?: string };
const plan = (specs: Record<string, Spec | string[]>): PlanV1 => ({
  summary: 's',
  subtasks: Object.entries(specs).map(([key, spec]) => {
    const s = Array.isArray(spec) ? { deps: spec } : spec;
    return {
      key,
      title: key,
      description: 'd',
      paths: s.paths ?? [],
      acceptance: ['a'],
      dependsOn: s.deps ?? [],
      ...(s.preferredModel ? { preferredModel: s.preferredModel } : {}),
    };
  }),
});

describe('validatePlanSemantics errors', () => {
  it('accepts a DAG, including a diamond', () => {
    const { errors } = validatePlanSemantics(plan({ S1: [], S2: ['S1'], S3: ['S1'], S4: ['S2', 'S3'] }));
    expect(errors).toEqual([]);
  });

  it('reports unknown and self dependencies', () => {
    expect(validatePlanSemantics(plan({ S1: ['S9'], S2: ['S2'] })).errors).toEqual([
      'S1 depends on unknown subtask S9',
      'S2 depends on itself',
    ]);
  });

  it('reports duplicate keys', () => {
    const p = plan({ S1: [] });
    p.subtasks.push({ ...(p.subtasks[0] as PlanV1['subtasks'][number]) });
    expect(validatePlanSemantics(p).errors).toEqual(['duplicate subtask key S1']);
  });

  it('reports a cycle with its path', () => {
    expect(validatePlanSemantics(plan({ S1: ['S2'], S2: ['S1'] })).errors).toEqual([
      'dependency cycle: S1 -> S2 -> S1',
    ]);
  });

  it('reports only the cycle, not the subtasks that merely depend on it', () => {
    const { errors } = validatePlanSemantics(
      plan({ S1: [], S2: ['S3'], S3: ['S4'], S4: ['S2'], S5: ['S3'] }),
    );
    expect(errors).toEqual(['dependency cycle: S2 -> S3 -> S4 -> S2']);
  });

  it('reports every cycle of the graph', () => {
    const { errors } = validatePlanSemantics(plan({ S1: ['S2'], S2: ['S1'], S3: ['S4'], S4: ['S3'] }));
    expect(errors).toEqual(['dependency cycle: S1 -> S2 -> S1', 'dependency cycle: S3 -> S4 -> S3']);
  });

  it('still finds a cycle when another error is present', () => {
    const { errors } = validatePlanSemantics(plan({ S1: ['S2'], S2: ['S1', 'S9'] }));
    expect(errors).toEqual(['S2 depends on unknown subtask S9', 'dependency cycle: S1 -> S2 -> S1']);
  });

  it('ignores a repeated dependency', () => {
    expect(validatePlanSemantics(plan({ S1: [], S2: ['S1', 'S1'] })).errors).toEqual([]);
  });
});

describe('validatePlanSemantics overlap warnings', () => {
  const overlaps = (specs: Record<string, Spec | string[]>) =>
    validatePlanSemantics(plan(specs)).warnings.overlaps;

  it('warns about independent subtasks whose paths intersect', () => {
    expect(overlaps({ S1: { paths: ['src/**'] }, S2: { paths: ['src/a.ts', 'docs/x.md'] } })).toEqual([
      { a: 'S1', b: 'S2', paths: ['src/**', 'src/a.ts'] },
    ]);
  });

  it('does not warn when one subtask depends on the other, directly or transitively', () => {
    expect(
      overlaps({
        S1: { paths: ['src/**'] },
        S2: { deps: ['S1'], paths: ['src/a.ts'] },
        S3: { deps: ['S2'], paths: ['src/b.ts'] },
      }),
    ).toEqual([]);
  });

  it('warns for siblings that share an ancestor', () => {
    expect(
      overlaps({
        S1: {},
        S2: { deps: ['S1'], paths: ['src/**'] },
        S3: { deps: ['S1'], paths: ['src/lib/**'] },
      }),
    ).toEqual([{ a: 'S2', b: 'S3', paths: ['src/**', 'src/lib/**'] }]);
  });

  it('does not warn for disjoint literal directories', () => {
    expect(overlaps({ S1: { paths: ['src/a/*.ts'] }, S2: { paths: ['src/b/*.ts'] } })).toEqual([]);
    expect(overlaps({ S1: { paths: ['src/a.ts'] }, S2: { paths: ['src/b.ts'] } })).toEqual([]);
    expect(overlaps({ S1: { paths: ['src/a'] }, S2: { paths: ['src/ab/c.ts'] } })).toEqual([]);
  });

  it('warns for an identical path, a directory and a file inside it, and a catch-all glob', () => {
    expect(overlaps({ S1: { paths: ['a.ts'] }, S2: { paths: ['a.ts'] } })).toHaveLength(1);
    expect(overlaps({ S1: { paths: ['src'] }, S2: { paths: ['src/a.ts'] } })).toHaveLength(1);
    expect(overlaps({ S1: { paths: ['**/*.ts'] }, S2: { paths: ['lib/a.ts'] } })).toHaveLength(1);
  });

  it('is conservative: globs that share a directory prefix are reported even if they may be disjoint', () => {
    expect(overlaps({ S1: { paths: ['src/*.ts'] }, S2: { paths: ['src/**/*.js'] } })).toHaveLength(1);
  });

  it.each([[''], ['.'], ['./'], ['/']])('treats %j as the whole repository and does not throw', (whole) => {
    expect(overlaps({ S1: { paths: [whole] }, S2: { paths: ['src/a.ts'] } })).toEqual([
      { a: 'S1', b: 'S2', paths: [whole, 'src/a.ts'].sort() },
    ]);
  });

  it('treats a leading slash like a repo-relative path', () => {
    expect(overlaps({ S1: { paths: ['/src/a.ts'] }, S2: { paths: ['src/a.ts'] } })).toHaveLength(1);
    expect(overlaps({ S1: { paths: ['/src/a.ts'] }, S2: { paths: ['src/b.ts'] } })).toEqual([]);
  });

  it('normalises ./ and backslashes', () => {
    expect(
      overlaps({ S1: { paths: ['./src/a.ts'] }, S2: { paths: ['src' + String.fromCharCode(92) + 'a.ts'] } }),
    ).toHaveLength(1);
  });

  it('reports no warnings for a plan with errors it cannot order', () => {
    expect(
      validatePlanSemantics(plan({ S1: { deps: ['S2'], paths: ['x'] }, S2: { deps: ['S1'], paths: ['x'] } }))
        .warnings.overlaps,
    ).toEqual([]);
  });
});

describe('validatePlanSemantics preferredModel', () => {
  const known = new Set(['cx/gpt-6', 'ds/deepseek-v4-flash']);

  it('removes an unknown preferredModel and warns', () => {
    const input = plan({ S1: { preferredModel: 'zz/nope' }, S2: { preferredModel: 'cx/gpt-6' } });
    const { errors, warnings, plan: cleaned } = validatePlanSemantics(input, { knownModels: known });
    expect(errors).toEqual([]);
    expect(warnings.models).toEqual([{ key: 'S1', preferredModel: 'zz/nope', reason: 'unknown_model' }]);
    expect(cleaned.subtasks[0]).not.toHaveProperty('preferredModel');
    expect(cleaned.subtasks[1]?.preferredModel).toBe('cx/gpt-6');
    expect(input.subtasks[0]?.preferredModel).toBe('zz/nope');
  });

  it('keeps a known one', () => {
    const input = plan({ S1: { preferredModel: 'ds/deepseek-v4-flash' } });
    const { warnings, plan: cleaned } = validatePlanSemantics(input, { knownModels: known });
    expect(warnings.models).toEqual([]);
    expect(cleaned.subtasks[0]?.preferredModel).toBe('ds/deepseek-v4-flash');
  });

  it('removes nothing without knownModels', () => {
    const input = plan({ S1: { preferredModel: 'zz/nope' } });
    const { warnings, plan: cleaned } = validatePlanSemantics(input);
    expect(warnings.models).toEqual([]);
    expect(cleaned.subtasks[0]?.preferredModel).toBe('zz/nope');
  });
});

describe('validatePlanSemantics brief warnings', () => {
  it('reports vague briefs of the cleaned plan', () => {
    expect(validatePlanSemantics(plan({ S1: { paths: ['a.ts'] } })).warnings.briefs).toEqual([]);
    expect(validatePlanSemantics(plan({ S1: [] })).warnings.briefs).toEqual([
      { key: 'S1', field: 'paths', reason: 'no_paths' },
    ]);
  });
});
