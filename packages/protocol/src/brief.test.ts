import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findVagueBriefs, VAGUE_PHRASES } from './brief.ts';
import type { PlanSubtaskV1 } from './types.ts';

const sub = (over: Partial<PlanSubtaskV1>): PlanSubtaskV1 => ({
  key: 'S1',
  title: 'T',
  description: 'Add src/greeting.txt.',
  paths: ['src/greeting.txt'],
  acceptance: ['src/greeting.txt exists'],
  dependsOn: [],
  ...over,
});

const flagged = (criterion: string) => findVagueBriefs({ subtasks: [sub({ acceptance: [criterion] })] });

describe('findVagueBriefs', () => {
  it('finds nothing in a concrete plan', () => {
    expect(
      findVagueBriefs({ subtasks: [sub({}), sub({ key: 'S2', acceptance: ['library refactored'] })] }),
    ).toEqual([]);
  });

  it('flags an empty description, empty paths and each vague criterion in order', () => {
    const subtask = sub({
      description: '  ',
      paths: [],
      acceptance: ['It works correctly', 'Hoạt động đúng như mong đợi', 'src/a.ts exists'],
    });
    expect(findVagueBriefs({ subtasks: [subtask] })).toEqual([
      { key: 'S1', field: 'description', reason: 'empty_description' },
      { key: 'S1', field: 'paths', reason: 'no_paths' },
      { key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'It works correctly' },
      { key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'Hoạt động đúng như mong đợi' },
    ]);
  });

  it('keeps subtask order', () => {
    const found = findVagueBriefs({
      subtasks: [sub({ key: 'S2', paths: [] }), sub({ key: 'S1', paths: [] })],
    });
    expect(found.map((w) => w.key)).toEqual(['S2', 'S1']);
  });

  it('accepts a vague phrase next to a concrete anchor', () => {
    for (const criterion of [
      '`parseX()` returns null for empty input and works correctly',
      'Returns 404 as expected',
      'src/a.ts compiles without errors',
      'parseDate handles errors',
      'user_id is correct',
      'Shows "Saved" properly',
      'GreetingCard renders properly',
      'format(x) works as expected',
      "Shows the 'Saved' toast properly",
      "Prints 'Hello, world' correctly",
    ]) {
      expect(flagged(criterion), criterion).toEqual([]);
    }
  });

  it('does not match vague phrases inside other words', () => {
    for (const criterion of ['Rejects incorrectly formatted input', 'Flags improperly nested tags']) {
      expect(flagged(criterion), criterion).toEqual([]);
    }
  });

  it('does not take an apostrophe for a quoted string', () => {
    expect(flagged("It doesn't crash and works correctly")).toHaveLength(1);
    expect(flagged("The user's settings are saved properly")).toHaveLength(1);
  });

  it('matches phrases case-insensitively', () => {
    expect(flagged('Everything WORKS AS EXPECTED')).toHaveLength(1);
  });

  it('lists exactly the spec phrases', () => {
    expect([...VAGUE_PHRASES]).toEqual([
      'works correctly',
      'works properly',
      'works as expected',
      'as expected',
      'properly',
      'correctly',
      'is correct',
      'no errors',
      'without errors',
      'handles errors',
      'is implemented',
      'is done',
      'hoạt động đúng',
      'chạy đúng',
      'như mong đợi',
      'không lỗi',
    ]);
  });

  it('imports nothing but types, so the web-ui bundle can load it', () => {
    const src = readFileSync(new URL('./brief.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/^import\s+(?!type\b)/m);
  });
});
