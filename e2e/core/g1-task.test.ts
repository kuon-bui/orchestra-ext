import { describe, expect, it } from 'vitest';
import { G1_CONVENTIONS, TASK_DESCRIPTION, TASK_TITLE } from '../helpers/g1-task.ts';

describe('G1 task text', () => {
  it('names both subtasks with disjoint paths and the agreed agents/models', () => {
    for (const s of [
      'src/compare-versions.js',
      'test/compare-versions.test.js',
      'src/allocate.js',
      'test/allocate.test.js',
    ])
      expect(TASK_DESCRIPTION).toContain(s);
    expect(TASK_DESCRIPTION).toMatch(/S1 \(preferredAgent: "claude"\)/);
    expect(TASK_DESCRIPTION).toMatch(/S2 \(preferredAgent: "9router", preferredModel: "ds\/deepseek-v4\.1-flash"\)/);
    expect(TASK_DESCRIPTION).toContain('dependsOn: []');
    expect(TASK_DESCRIPTION).toContain('`npm test`');
  });

  it('points at docs/CONVENTIONS.md and tells the planner not to restate it', () => {
    expect(TASK_DESCRIPTION).toContain('docs/CONVENTIONS.md');
    expect(TASK_DESCRIPTION).toMatch(/do not (copy|restate)[^.]*/i);
  });

  it('states rules only, without trap values or the old task', () => {
    for (const v of ['beta.11', '-01', '0a', '-a..b', 'multiply(', 'divide('])
      expect(TASK_DESCRIPTION + TASK_TITLE).not.toContain(v);
    expect(TASK_DESCRIPTION).toContain('SemVer 2.0.0');
    expect(TASK_DESCRIPTION).toMatch(/largest remainder/i);
  });
});

describe('G1_CONVENTIONS', () => {
  it('has exactly 8 numbered rules with the agreed content', () => {
    expect(G1_CONVENTIONS.match(/^\d+\. /gm)).toHaveLength(8);
    for (const s of [
      '// SPDX-License-Identifier: MIT',
      'default export',
      'Object.freeze',
      "describe('invalid input')",
      '@example',
      'console',
    ])
      expect(G1_CONVENTIONS).toContain(s);
    expect(G1_CONVENTIONS).toMatch(/"<functionName>: <description>"/);
  });

  it('applies the SPDX rule to new files only, so the existing src/math.js stays valid', () => {
    expect(G1_CONVENTIONS).toMatch(/new file[^\n]*SPDX/i);
  });
});
