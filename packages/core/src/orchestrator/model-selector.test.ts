import { describe, expect, it } from 'vitest';
import { ModelSelector, targetTier } from './model-selector.ts';

describe('targetTier', () => {
  it('plan and integrate_fix are always quality', () => {
    expect(targetTier('plan', undefined, false)).toBe('quality');
    expect(targetTier('plan', 'low', false)).toBe('quality');
    expect(targetTier('integrate_fix', undefined, false)).toBe('quality');
    expect(targetTier('integrate_fix', 'low', false)).toBe('quality');
  });

  it('implement maps complexity: low→fast, medium→balanced, high→quality, undefined→balanced', () => {
    expect(targetTier('implement', 'low', false)).toBe('fast');
    expect(targetTier('implement', 'medium', false)).toBe('balanced');
    expect(targetTier('implement', 'high', false)).toBe('quality');
    expect(targetTier('implement', undefined, false)).toBe('balanced');
  });

  it('review floors at balanced: low→balanced, medium→balanced, high→quality', () => {
    expect(targetTier('review', 'low', false)).toBe('balanced');
    expect(targetTier('review', 'medium', false)).toBe('balanced');
    expect(targetTier('review', 'high', false)).toBe('quality');
    expect(targetTier('review', undefined, false)).toBe('balanced');
  });

  it('fix with escalate steps one tier up from previous tier', () => {
    expect(targetTier('fix', undefined, true, 'fast')).toBe('balanced');
    expect(targetTier('fix', undefined, true, 'balanced')).toBe('quality');
    expect(targetTier('fix', undefined, true, 'quality')).toBe('quality');
  });
});

describe('ModelSelector', () => {
  let now = 1000;
  const clock = { now: () => now };
  const selector = () => new ModelSelector({ clock, cooldownMs: () => 600_000 });

  const agentWithTiers = {
    model: 'ds/deepseek-v4-flash',
    modelTiers: {
      'cx/gpt-6-luna': { tier: 'quality' as const, provider: 'openai' },
      'gemini/gemini-3.8-flash': { tier: 'balanced' as const, provider: 'google' },
      'ds/deepseek-v4-flash': { tier: 'fast' as const, provider: 'deepseek' },
    },
    modelByKind: {
      plan: 'cx/gpt-6-luna',
    },
  };

  it('task pin wins over everything with source task', () => {
    const s = selector();
    s.coolDown('9router', 'cx/gpt-6-luna');
    const res = s.select({
      kind: 'plan',
      agentId: '9router',
      agent: agentWithTiers,
      pins: { plan: { model: 'cx/gpt-6-luna' } },
    });
    expect(res).toEqual({ ok: true, model: 'cx/gpt-6-luna', source: 'task' });
  });

  it('preferredModel is used for implement when auto is enabled and model available', () => {
    const s = selector();
    const res = s.select({
      kind: 'implement',
      agentId: '9router',
      agent: agentWithTiers,
      available: ['cx/gpt-6-luna', 'gemini/gemini-3.8-flash', 'ds/deepseek-v4-flash'],
      subtask: { preferredModel: 'gemini/gemini-3.8-flash', reviewRound: 0 },
    });
    expect(res).toEqual({ ok: true, model: 'gemini/gemini-3.8-flash', source: 'plan' });
  });

  it('preferredModel is ignored for review and ignored for an agent without modelTiers', () => {
    const s = selector();
    // For review: ignored, picks auto
    const reviewRes = s.select({
      kind: 'review',
      agentId: '9router',
      agent: agentWithTiers,
      available: ['cx/gpt-6-luna', 'gemini/gemini-3.8-flash', 'ds/deepseek-v4-flash'],
      subtask: { preferredModel: 'ds/deepseek-v4-flash', reviewRound: 0 },
    });
    expect(reviewRes).toEqual({ ok: true, model: 'gemini/gemini-3.8-flash', source: 'auto' });

    // For agent without modelTiers: ignored and returned as ignoredPreferredModel
    const noTiersRes = s.select({
      kind: 'implement',
      agentId: 'claude',
      agent: { model: 'sonnet' },
      subtask: { preferredModel: 'opus', reviewRound: 0 },
    });
    expect(noTiersRes).toEqual({
      ok: true,
      model: 'sonnet',
      source: 'default',
      ignoredPreferredModel: 'opus',
    });
  });

  it('modelByKind gives source config', () => {
    const s = selector();
    const res = s.select({
      kind: 'plan',
      agentId: '9router',
      agent: agentWithTiers,
    });
    expect(res).toEqual({ ok: true, model: 'cx/gpt-6-luna', source: 'config' });
  });

  it('auto picks target tier model, preferring different provider for review', () => {
    const s = selector();
    const res = s.select({
      kind: 'review',
      agentId: '9router',
      agent: {
        modelTiers: {
          'cc/sonnet': { tier: 'balanced' as const, provider: 'anthropic' },
          'gemini/flash': { tier: 'balanced' as const, provider: 'google' },
        },
      },
      avoidProvider: 'anthropic',
    });
    expect(res).toEqual({ ok: true, model: 'gemini/flash', source: 'auto' });
  });

  it('fallback: everything at target tier cooling down tries higher tier, then lower, then level 5', () => {
    const s = selector();
    // target tier for implement medium is balanced ('gemini/gemini-3.8-flash')
    s.coolDown('9router', 'gemini/gemini-3.8-flash');
    // higher tier is quality ('cx/gpt-6-luna')
    const res1 = s.select({
      kind: 'implement',
      agentId: '9router',
      agent: agentWithTiers,
      subtask: { complexity: 'medium', reviewRound: 0 },
    });
    expect(res1).toEqual({ ok: true, model: 'cx/gpt-6-luna', source: 'auto' });

    // quality also cooling down -> falls back to lower tier fast ('ds/deepseek-v4-flash')
    s.coolDown('9router', 'cx/gpt-6-luna');
    const res2 = s.select({
      kind: 'implement',
      agentId: '9router',
      agent: agentWithTiers,
      subtask: { complexity: 'medium', reviewRound: 0 },
    });
    expect(res2).toEqual({ ok: true, model: 'ds/deepseek-v4-flash', source: 'auto' });

    // all cooling down -> soft levels never return a cooled-down model
    s.coolDown('9router', 'ds/deepseek-v4-flash');
    const res3 = s.select({
      kind: 'implement',
      agentId: '9router',
      agent: agentWithTiers,
      subtask: { complexity: 'medium', reviewRound: 0 },
    });
    // agent.model is also cooling down, so level 5 has nothing uncooled
    expect(res3).toEqual({ ok: true, model: null, source: 'default' });
  });

  it('fix without escalate returns previousModel', () => {
    const s = selector();
    const res = s.select({
      kind: 'fix',
      agentId: '9router',
      agent: agentWithTiers,
      previousModel: 'ds/deepseek-v4-flash',
      escalate: false,
    });
    expect(res).toEqual({ ok: true, model: 'ds/deepseek-v4-flash', source: 'auto' });

    const resNull = s.select({
      kind: 'fix',
      agentId: 'claude',
      agent: {},
      previousModel: null,
      escalate: false,
    });
    expect(resNull).toEqual({ ok: true, model: null, source: 'default' });
  });

  it('avoidPair never returns the same (agentId, model) pair', () => {
    const s = selector();
    const res = s.select({
      kind: 'review',
      agentId: 'codex',
      agent: { model: 'o3' },
      avoidPair: { agentId: 'codex', model: 'o3' },
    });
    expect(res).toEqual({ ok: false, reason: 'pair_conflict' });
  });

  it('avoidPair rejects when default model cooling down and fallback null conflicts with avoidPair', () => {
    const s = selector();
    s.coolDown('codex', 'o3');
    const res = s.select({
      kind: 'review',
      agentId: 'codex',
      agent: { model: 'o3' },
      avoidPair: { agentId: 'codex', model: null },
    });
    expect(res).toEqual({ ok: false, reason: 'pair_conflict' });
  });

  it('cooldown expires after cooldownMs', () => {
    const s = selector();
    s.coolDown('9router', 'cx/m1');
    expect(s.cooldownUntil('9router', 'cx/m1')).toBe(1000 + 600_000);
    now += 600_001;
    expect(s.cooldownUntil('9router', 'cx/m1')).toBeUndefined();
  });

  it('consumeSwitch allows 3 switches per key', () => {
    const s = selector();
    const k1 = { taskId: 'T1', subtaskId: 'S1', kind: 'implement' as const };
    const k2 = { taskId: 'T1', subtaskId: 'S1', kind: 'review' as const };
    expect(s.consumeSwitch(k1)).toBe(true);
    expect(s.consumeSwitch(k1)).toBe(true);
    expect(s.consumeSwitch(k1)).toBe(true);
    expect(s.consumeSwitch(k1)).toBe(false);
    // Different kind has its own budget
    expect(s.consumeSwitch(k2)).toBe(true);
  });

  it('noteFailure cools a pair down for model and upstream failures only', () => {
    const s = selector();
    s.noteFailure('model_failed', '9router', 'cx/a');
    s.noteFailure('rate_limited', '9router', 'cx/b');
    s.noteFailure('failed', '9router', 'cx/c');
    s.noteFailure('timed_out', '9router', 'cx/d');
    s.noteFailure('rate_limited', '9router', undefined);
    expect(s.cooldownUntil('9router', 'cx/a')).toBeDefined();
    expect(s.cooldownUntil('9router', 'cx/b')).toBeDefined();
    expect(s.cooldownUntil('9router', 'cx/c')).toBeUndefined();
    expect(s.cooldownUntil('9router', 'cx/d')).toBeUndefined();
  });

  it('a pinned model is still chosen while its pair is cooling down', () => {
    const s = selector();
    s.noteFailure('rate_limited', '9router', 'cx/pinned');
    const res = s.select({
      kind: 'implement',
      agentId: '9router',
      agent: { modelTiers: { 'cx/pinned': { tier: 'balanced' }, 'cx/other': { tier: 'balanced' } } },
      pins: { implement: { model: 'cx/pinned' } },
    });
    expect(res).toEqual({ ok: true, model: 'cx/pinned', source: 'task' });
  });

  it('selectSwitchTarget rejects default model already excluded and unknown null default, while allowing remaining models', () => {
    const s = selector();
    expect(
      s.selectSwitchTarget({
        kind: 'implement',
        agentId: 'a',
        agent: { model: 'X' },
        exclude: ['X'],
      }),
    ).toEqual({ ok: false, reason: 'no_target' });

    expect(
      s.selectSwitchTarget({
        kind: 'implement',
        agentId: 'a',
        agent: { modelTiers: { A: { tier: 'balanced' } } },
        exclude: ['A'],
      }),
    ).toEqual({ ok: false, reason: 'no_target' });

    expect(
      s.selectSwitchTarget({
        kind: 'implement',
        agentId: 'a',
        agent: { model: 'X', modelTiers: { X: { tier: 'balanced' }, Y: { tier: 'balanced' } } },
        exclude: ['X'],
      }),
    ).toEqual({ ok: true, model: 'Y', source: 'auto' });

    s.coolDown('a', 'X');
    expect(
      s.selectSwitchTarget({
        kind: 'implement',
        agentId: 'a',
        agent: { model: 'X', modelByKind: { implement: 'Z' } },
        exclude: ['Z'],
      }),
    ).toEqual({ ok: true, model: null, source: 'default' });

    expect(
      s.selectSwitchTarget({
        kind: 'fix',
        agentId: 'a',
        agent: { model: 'X', modelTiers: { X: { tier: 'balanced' }, Y: { tier: 'balanced' } } },
        previousModel: null,
        escalate: false,
        exclude: ['X'],
      }),
    ).toEqual({ ok: true, model: 'Y', source: 'auto' });
  });
});
