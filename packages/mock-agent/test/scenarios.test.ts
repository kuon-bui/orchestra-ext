import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validatePlan, validateReport, validateReview } from '@orchestra/protocol';
import { loadScenario, parseScenario, stepsForPrompt } from '../src/scenario.ts';
import { scenarioPath } from '../src/index.ts';

const scenariosDir = new URL('../scenarios/', import.meta.url);
const names = readdirSync(scenariosDir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.replace(/\.json$/, ''));

function resultOf(name: string): unknown {
  const steps = loadScenario(scenarioPath(name)).prompts.flat();
  const step = steps.find((s) => 'result' in s);
  if (!step || !('result' in step)) throw new Error(`${name} has no result step`);
  return step.result;
}

describe('shipped scenarios', () => {
  it('ships the documented set', () => {
    expect(names.sort()).toEqual(
      [
        'bad-schema',
        'crash',
        'hang',
        'implement-bad-report-then-ok',
        'implement-crash-then-ok',
        'implement-ok',
        'implement-per-subtask',
        'implement-shared-file',
        'integrate-fix-ok',
        'permission',
        'plan-bad-schema-then-ok',
        'plan-cyclic',
        'plan-ok',
        'plan-overlap',
        'rate-limit-then-ok',
        'review-approve',
        'review-approve-with-blocker-issue',
        'review-bad-schema-then-ok',
        'review-modifies-files',
        'review-plants-nested-repo',
        'review-reject',
        'review-request-changes',
      ].sort(),
    );
  });

  it.each(names)('%s parses', (name) => {
    expect(() => loadScenario(scenarioPath(name))).not.toThrow();
  });

  it('plan-ok result is a valid plan.v1 with 2 subtasks', () => {
    const res = validatePlan(resultOf('plan-ok'));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.subtasks).toHaveLength(2);
  });

  it('plan-bad-schema-then-ok fails the schema twice and then yields a valid plan.v1', () => {
    const results = loadScenario(scenarioPath('plan-bad-schema-then-ok')).prompts.map((steps) => {
      const step = steps.find((s) => 'result' in s);
      return step && 'result' in step ? step.result : undefined;
    });
    expect(results.map((r) => validatePlan(r).ok)).toEqual([false, false, true]);
  });

  it.each(['plan-cyclic', 'plan-overlap'])('%s result is a schema-valid plan.v1', (name) => {
    expect(validatePlan(resultOf(name)).ok).toBe(true);
  });

  it('implement-ok result is a valid report.v1', () => {
    expect(validateReport(resultOf('implement-ok')).ok).toBe(true);
  });

  const resultsPerPrompt = (name: string) =>
    loadScenario(scenarioPath(name)).prompts.map((steps) => {
      const step = steps.find((s) => 'result' in s);
      return step && 'result' in step ? step.result : undefined;
    });

  it.each([
    ['implement-per-subtask', [true]],
    ['implement-shared-file', [true]],
    ['integrate-fix-ok', [true]],
    ['implement-crash-then-ok', [undefined, true]],
    ['implement-bad-report-then-ok', [false, true]],
    ['rate-limit-then-ok', [undefined, true]],
  ])('%s reports per prompt as expected', (name, expected) => {
    expect(resultsPerPrompt(name).map((r) => (r === undefined ? undefined : validateReport(r).ok))).toEqual(
      expected,
    );
  });

  it.each([
    'review-approve',
    'review-request-changes',
    'review-approve-with-blocker-issue',
    'review-modifies-files',
    'review-plants-nested-repo',
    'review-reject',
  ])('%s result is a valid review.v1', (name) => {
    expect(validateReview(resultOf(name)).ok).toBe(true);
  });

  it('review-bad-schema-then-ok fails the schema once and then reviews', () => {
    expect(resultsPerPrompt('review-bad-schema-then-ok').map((r) => validateReview(r).ok)).toEqual([
      false,
      true,
    ]);
  });

  it('review-request-changes asks for changes and approve approves', () => {
    expect(resultOf('review-request-changes')).toMatchObject({ verdict: 'request_changes' });
    expect(resultOf('review-approve')).toMatchObject({ verdict: 'approve' });
  });

  it('bad-schema result is invalid against every result schema', () => {
    const result = resultOf('bad-schema');
    expect(validatePlan(result).ok).toBe(false);
    expect(validateReport(result).ok).toBe(false);
    expect(validateReview(result).ok).toBe(false);
  });
});

describe('parseScenario', () => {
  it('accepts a minimal scenario and applies list reuse', () => {
    const s = parseScenario({ prompts: [[{ say: 'a' }], [{ say: 'b' }]] });
    expect(stepsForPrompt(s, 0)).toEqual([{ say: 'a' }]);
    expect(stepsForPrompt(s, 1)).toEqual([{ say: 'b' }]);
    expect(stepsForPrompt(s, 7)).toEqual([{ say: 'b' }]);
  });

  it.each([
    ['empty step', { prompts: [[{}]] }, /expected exactly one of/],
    ['two actions in one step', { prompts: [[{ say: 'a', sleep: 1 }]] }, /expected exactly one of/],
    ['unknown top-level key', { prompts: [[]], extra: 1 }, /scenario/],
    ['no prompts', { prompts: [] }, /scenario\.prompts/],
    ['bad channel', { prompts: [[{ say: 'a', channel: 'loud' }]] }, /prompts\[0\]\[0\]\.say\.channel/],
    [
      'bad via',
      { prompts: [[{ writeFile: { path: 'a', content: '', via: 'ftp' } }]] },
      /writeFile\.writeFile\.via/,
    ],
    ['hang must be true', { prompts: [[{ hang: false }]] }, /hang/],
    ['exit code range', { prompts: [[{ exit: 999 }]] }, /exit/],
    ['stop reason', { prompts: [[{ stop: 'cancelled' }]] }, /stop/],
    [
      'stray key beside permission',
      { prompts: [[{ permission: { tool: 't' }, onReject: 'maybe' }]] },
      /onReject/,
    ],
  ])('rejects %s', (_name, raw, message) => {
    expect(() => parseScenario(raw)).toThrow(message);
  });

  it('reports a missing scenario file clearly', () => {
    expect(() => loadScenario(scenarioPath('does-not-exist'))).toThrow(/cannot read scenario file/);
  });
});
