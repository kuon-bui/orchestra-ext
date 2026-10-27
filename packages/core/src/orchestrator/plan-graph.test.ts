import type { PlanV1 } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { planGraphErrors } from './plan-graph.ts';

const plan = (deps: Record<string, string[]>): PlanV1 => ({
  summary: 's',
  subtasks: Object.entries(deps).map(([key, dependsOn]) => ({
    key,
    title: key,
    description: 'd',
    paths: [],
    acceptance: ['a'],
    dependsOn,
  })),
});

describe('planGraphErrors', () => {
  it('accepts a DAG, including a diamond', () => {
    expect(planGraphErrors(plan({ S1: [], S2: ['S1'], S3: ['S1'], S4: ['S2', 'S3'] }))).toEqual([]);
  });

  it('reports unknown and self dependencies', () => {
    expect(planGraphErrors(plan({ S1: ['S9'], S2: ['S2'] }))).toEqual([
      'S1 depends on unknown subtask S9',
      'S2 depends on itself',
    ]);
  });

  it('reports duplicate keys', () => {
    const p = plan({ S1: [] });
    p.subtasks.push({ ...(p.subtasks[0] as PlanV1['subtasks'][number]) });
    expect(planGraphErrors(p)).toEqual(['duplicate subtask key S1']);
  });

  it('reports a cycle and names the subtasks stuck in or behind it', () => {
    expect(planGraphErrors(plan({ S1: [], S2: ['S3'], S3: ['S2'], S4: ['S3'] }))).toEqual([
      'dependency cycle among S2, S3, S4',
    ]);
  });
});
