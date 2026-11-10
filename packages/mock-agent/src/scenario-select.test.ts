import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveScenarioFile, readTaskFrontMatter } from './scenario-select.ts';

let dir: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function setup(files: Record<string, unknown>, taskMd?: string): string {
  dir = mkdtempSync(path.join(os.tmpdir(), 'mock-scenario-dir-'));
  const scenarios = path.join(dir, 'scenarios');
  mkdirSync(scenarios, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(path.join(scenarios, name), JSON.stringify(body));
  }
  if (taskMd !== undefined) writeFileSync(path.join(dir, 'ORCHESTRA_TASK.md'), taskMd);
  return scenarios;
}

describe('readTaskFrontMatter', () => {
  it('parses kind, taskId, subtaskKey, round from YAML front-matter', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mock-fm-'));
    writeFileSync(
      path.join(dir, 'ORCHESTRA_TASK.md'),
      ['---', 'kind: implement', 'taskId: 01ABC', 'subtaskKey: S2', 'round: 1', '---', '', '# Task'].join('\n'),
    );
    expect(readTaskFrontMatter(dir)).toEqual({
      kind: 'implement',
      taskId: '01ABC',
      subtaskKey: 'S2',
      round: 1,
    });
  });

  it('omits subtaskKey when absent and defaults round missing to undefined', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mock-fm-'));
    writeFileSync(
      path.join(dir, 'ORCHESTRA_TASK.md'),
      ['---', 'kind: plan', 'taskId: 01XYZ', '---'].join('\n'),
    );
    expect(readTaskFrontMatter(dir)).toEqual({ kind: 'plan', taskId: '01XYZ' });
  });
});

describe('resolveScenarioFile', () => {
  const empty = { prompts: [[{ say: 'x' }]] };

  it('selects kind.json for plan (no subtaskKey)', () => {
    const scenarios = setup({ 'plan.json': empty }, '---\nkind: plan\ntaskId: T1\nround: 0\n---\n');
    expect(resolveScenarioFile(scenarios, dir)).toBe(path.join(scenarios, 'plan.json'));
  });

  it('prefers kind-subtaskKey-rN.json then kind-subtaskKey.json then kind.json', () => {
    const scenarios = setup(
      {
        'implement.json': empty,
        'implement-S1.json': empty,
        'implement-S1-r0.json': empty,
      },
      '---\nkind: implement\ntaskId: T1\nsubtaskKey: S1\nround: 0\n---\n',
    );
    expect(resolveScenarioFile(scenarios, dir)).toBe(path.join(scenarios, 'implement-S1-r0.json'));
  });

  it('falls back to kind-subtaskKey.json when round-specific file missing', () => {
    const scenarios = setup(
      { 'implement-S2.json': empty, 'implement.json': empty },
      '---\nkind: implement\ntaskId: T1\nsubtaskKey: S2\nround: 3\n---\n',
    );
    expect(resolveScenarioFile(scenarios, dir)).toBe(path.join(scenarios, 'implement-S2.json'));
  });

  it('falls back to kind-rN.json then kind.json', () => {
    const scenarios = setup(
      { 'review-r1.json': empty, 'review.json': empty },
      '---\nkind: review\ntaskId: T1\nsubtaskKey: S1\nround: 1\n---\n',
    );
    // subtask-specific missing → kind-rN
    expect(resolveScenarioFile(scenarios, dir)).toBe(path.join(scenarios, 'review-r1.json'));
  });

  it('throws when no matching scenario file exists', () => {
    const scenarios = setup({ 'other.json': empty }, '---\nkind: plan\ntaskId: T1\nround: 0\n---\n');
    expect(() => resolveScenarioFile(scenarios, dir)).toThrow(/no scenario/i);
  });

  it('falls back to default files only when ORCHESTRA_TASK.md is missing', () => {
    const scenarios = setup({ 'plan.json': empty });
    expect(resolveScenarioFile(scenarios, dir)).toBe(path.join(scenarios, 'plan.json'));
  });

  it('throws ScenarioError when ORCHESTRA_TASK.md exists but has invalid front-matter', () => {
    const scenarios = setup({ 'plan.json': empty }, 'broken task file without front-matter');
    expect(() => resolveScenarioFile(scenarios, dir)).toThrow(/front-matter/i);
  });
});
