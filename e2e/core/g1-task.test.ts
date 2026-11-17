import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    expect(TASK_DESCRIPTION).toMatch(/S2 \(preferredAgent: "9router", preferredModel: "gcli\/grok-4\.5"\)/);
    expect(TASK_DESCRIPTION).toContain('dependsOn: []');
    expect(TASK_DESCRIPTION).toContain('`npm test`');
  });

  it('points at docs/CONVENTIONS.md and tells the planner not to restate it', () => {
    expect(TASK_DESCRIPTION).toContain('docs/CONVENTIONS.md');
    expect(TASK_DESCRIPTION).toMatch(/do not (copy|restate)[^.]*/i);
  });

  it('forbids the planner from adding concrete example values to acceptance criteria', () => {
    expect(TASK_DESCRIPTION).toMatch(/acceptance criteria[^.]*general terms/i);
    expect(TASK_DESCRIPTION).toMatch(/do not add concrete example (inputs|values)/i);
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

  it('scopes every rule to files a task adds, so existing files never need changes', () => {
    expect(G1_CONVENTIONS).toMatch(/files a task adds/i);
    expect(G1_CONVENTIONS).toMatch(/existing files[^\n]*not (required|have) to change/i);
  });
});

describe('prepareSampleRepo', () => {
  it('commits docs/CONVENTIONS.md with the config and leaves the repo clean', async () => {
    // @ts-expect-error -- scripts/g1/task.mjs is an untyped script; the assertions below check its shape.
    const { prepareSampleRepo, G1_CONVENTIONS: exported } = await import('../../scripts/g1/task.mjs');
    const home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g1-home-'));
    const repo = prepareSampleRepo({ home });
    try {
      expect(exported).toBe(G1_CONVENTIONS);
      expect(readFileSync(path.join(repo.path, 'docs', 'CONVENTIONS.md'), 'utf8')).toBe(G1_CONVENTIONS);
      expect(repo.git(['status', '--porcelain'])).toBe('');
      expect(repo.git(['show', '--name-only', '--format=', 'HEAD']).split('\n').sort()).toEqual([
        '.orchestra/orchestra.config.json',
        'docs/CONVENTIONS.md',
      ]);
    } finally {
      repo.cleanup();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  it('leaves docs/CONVENTIONS.md out with conventions: false (for runs that edit existing files)', async () => {
    // @ts-expect-error -- scripts/g1/task.mjs is an untyped script; the assertions below check its shape.
    const { prepareSampleRepo } = await import('../../scripts/g1/task.mjs');
    const home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g1-home-'));
    const repo = prepareSampleRepo({ home, conventions: false });
    try {
      expect(existsSync(path.join(repo.path, 'docs', 'CONVENTIONS.md'))).toBe(false);
      expect(repo.git(['status', '--porcelain'])).toBe('');
      expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('.orchestra/orchestra.config.json');
    } finally {
      repo.cleanup();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);
});
