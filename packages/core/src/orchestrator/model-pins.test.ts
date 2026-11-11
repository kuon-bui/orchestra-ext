import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { AgentRole } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '../agents/registry.ts';
import { resolvePins } from './model-pins.ts';
import type { PinContext, RawPins } from './model-pins.ts';

type AgentSpec = {
  roles?: AgentRole[];
  /** Health model list; absent means the agent has not reported one. */
  models?: string[];
  tiers?: string[];
};

function context(agents: Record<string, AgentSpec>, requireDifferentReviewer = true): PinContext {
  const configs = new Map<string, AgentConfig>();
  for (const [id, spec] of Object.entries(agents)) {
    configs.set(id, {
      id,
      transport: 'acp',
      command: id,
      roles: spec.roles ?? ['planner', 'implementer', 'reviewer'],
      maxConcurrent: 1,
      ...(spec.tiers
        ? { modelTiers: Object.fromEntries(spec.tiers.map((m) => [m, { tier: 'fast' as const }])) }
        : {}),
    });
  }
  return {
    agents: (id) => configs.get(id),
    ids: () => [...configs.keys()],
    models: (id) => agents[id]?.models,
    requireDifferentReviewer,
  };
}

function failure(raw: RawPins, ctx: PinContext, options?: { plannerAgent?: string }): OrchestraError {
  try {
    resolvePins(raw, ctx, options);
  } catch (err) {
    expect(err).toBeInstanceOf(OrchestraError);
    return err as OrchestraError;
  }
  throw new Error('expected resolvePins to throw');
}

const solo = context({ router: { models: ['ds/a', 'cx/b'] } });

describe('resolvePins', () => {
  it('returns no pins for no input', () => {
    expect(resolvePins({}, solo)).toEqual({});
  });

  it('resolves the agent of a model that belongs to exactly one agent', () => {
    const ctx = context({ a: { models: ['m1'] }, b: { models: ['m2'] } });
    expect(resolvePins({ implement: { model: 'm2' } }, ctx)).toEqual({
      implement: { agent: 'b', model: 'm2' },
    });
  });

  it('finds the model in modelTiers when the agent reports no list', () => {
    const ctx = context({ a: { tiers: ['t1'] }, b: { models: ['m2'] } });
    expect(resolvePins({ plan: { model: 't1' } }, ctx)).toEqual({ plan: { agent: 'a', model: 't1' } });
  });

  it('resolves a model offered by two agents when only one has the role for the kind', () => {
    const ctx = context({
      nr: { roles: ['planner', 'implementer'], models: ['ds/a'] },
      'nr-rev': { roles: ['reviewer'], models: ['ds/a'] },
    });
    expect(resolvePins({ implement: { model: 'ds/a' } }, ctx)).toEqual({
      implement: { agent: 'nr', model: 'ds/a' },
    });
    expect(resolvePins({ review: { model: 'ds/a' } }, ctx)).toEqual({
      review: { agent: 'nr-rev', model: 'ds/a' },
    });
  });

  it('rejects a modelTiers model the agent no longer reports', () => {
    const ctx = context({ nr: { models: ['a', 'b'], tiers: ['c'] } });
    const err = failure({ implement: { model: 'c' } }, ctx);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('unknown model "c"');
  });

  it('expands all into plan, implement, fix and integrate_fix but not review', () => {
    expect(resolvePins({ all: { model: 'ds/a' } }, solo)).toEqual({
      plan: { agent: 'router', model: 'ds/a' },
      implement: { agent: 'router', model: 'ds/a' },
      fix: { model: 'ds/a' },
      integrate_fix: { agent: 'router', model: 'ds/a' },
    });
  });

  it('lets an explicit kind beat all', () => {
    const pins = resolvePins({ all: { model: 'ds/a' }, implement: { model: 'cx/b' } }, solo);
    expect(pins.implement).toEqual({ agent: 'router', model: 'cx/b' });
    expect(pins.plan).toEqual({ agent: 'router', model: 'ds/a' });
  });

  it('rejects an unknown pinned agent', () => {
    const err = failure({ implement: { agent: 'ghost', model: 'ds/a' } }, solo);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('unknown agent "ghost"');
    expect(err.data).toMatchObject({ kind: 'implement', agent: 'ghost' });
  });

  it.each([
    ['plan', 'planner'],
    ['review', 'reviewer'],
    ['implement', 'implementer'],
    ['integrate_fix', 'implementer'],
  ] as const)('rejects a %s pin on an agent without the %s role', (kind, role) => {
    const roles: AgentRole[] = (['planner', 'implementer', 'reviewer'] as const).filter((r) => r !== role);
    const ctx = context({ a: { roles, models: ['m'] } });
    const err = failure({ [kind]: { agent: 'a', model: 'm' } }, ctx);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe(`agent "a" lacks the ${role} role for ${kind}`);
    expect(err.data).toMatchObject({ kind, agent: 'a' });
  });

  it('rejects a typo model', () => {
    const err = failure({ implement: { model: 'ds/typo' } }, solo);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('unknown model "ds/typo"');
    expect(err.data).toMatchObject({ kind: 'implement', model: 'ds/typo' });
  });

  it('rejects a model offered by several agents unless the agent is written', () => {
    const ctx = context({ a: { models: ['ds/deepseek-v4-flash'] }, b: { models: ['ds/deepseek-v4-flash'] } });
    const err = failure({ implement: { model: 'ds/deepseek-v4-flash' } }, ctx);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('model "ds/deepseek-v4-flash" is offered by a, b: write <agent>:<model>');
    expect(err.data).toMatchObject({ kind: 'implement', model: 'ds/deepseek-v4-flash', agents: ['a', 'b'] });
    expect(resolvePins({ implement: { agent: 'b', model: 'ds/deepseek-v4-flash' } }, ctx)).toEqual({
      implement: { agent: 'b', model: 'ds/deepseek-v4-flash' },
    });
  });

  it('rejects a model the pinned agent does not offer when its list is known', () => {
    const err = failure({ implement: { agent: 'router', model: 'ds/typo' } }, solo);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('model "ds/typo" is not offered by router');
  });

  it('accepts any model of a pinned agent whose list is unknown', () => {
    const ctx = context({ a: {} });
    expect(resolvePins({ implement: { agent: 'a', model: 'whatever' } }, ctx)).toEqual({
      implement: { agent: 'a', model: 'whatever' },
    });
  });

  it('keeps a model id with a slash and a colon tag unchanged', () => {
    const ctx = context({ '9router': { models: ['ds/a:latest'] } });
    expect(resolvePins({ implement: { agent: '9router', model: 'ds/a:latest' } }, ctx)).toEqual({
      implement: { agent: '9router', model: 'ds/a:latest' },
    });
    expect(resolvePins({ plan: { model: 'ds/a:latest' } }, ctx)).toEqual({
      plan: { agent: '9router', model: 'ds/a:latest' },
    });
  });

  it.each([
    ['a non-object', 'x', 'models must be an object of pins by run kind'],
    ['an unknown kind', { deploy: { model: 'ds/a' } }, 'unknown pin kind "deploy"'],
    ['a pin without a model', { plan: {} }, 'pin "plan" needs a model and, optionally, an agent'],
    ['an empty model', { plan: { model: '' } }, 'pin "plan" needs a model and, optionally, an agent'],
    [
      'a non-string agent',
      { plan: { agent: 3, model: 'ds/a' } },
      'pin "plan" needs a model and, optionally, an agent',
    ],
  ])('rejects %s', (_name, raw, message) => {
    const err = failure(raw as RawPins, solo);
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe(message);
  });

  describe('review against implement', () => {
    const ctx = (requireDifferentReviewer: boolean) =>
      context({ router: { models: ['ds/a', 'cx/b'] } }, requireDifferentReviewer);

    it('rejects the same pair when requireDifferentReviewer is on', () => {
      const err = failure(
        { implement: { model: 'ds/a' }, review: { agent: 'router', model: 'ds/a' } },
        ctx(true),
      );
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toBe('review pin router:ds/a equals the implement pin: the reviewer must differ');
      expect(err.data).toMatchObject({ kind: 'review', agent: 'router', model: 'ds/a' });
    });

    it('accepts the same agent with another model', () => {
      expect(
        resolvePins({ implement: { model: 'ds/a' }, review: { model: 'cx/b' } }, ctx(true)).review,
      ).toEqual({
        agent: 'router',
        model: 'cx/b',
      });
    });

    it('accepts the same pair when requireDifferentReviewer is off', () => {
      expect(
        resolvePins({ implement: { model: 'ds/a' }, review: { model: 'ds/a' } }, ctx(false)).review,
      ).toEqual({
        agent: 'router',
        model: 'ds/a',
      });
    });

    it('does not let all supply the review pin', () => {
      expect(resolvePins({ all: { model: 'ds/a' } }, ctx(true)).review).toBeUndefined();
    });
  });

  describe('plannerAgent', () => {
    it('a plan pin without an agent takes plannerAgent even when several planners offer the model', () => {
      const ctx = context({ claude: { models: ['sonnet'] }, router: { models: ['sonnet'] } });
      expect(resolvePins({ plan: { model: 'sonnet' } }, ctx, { plannerAgent: 'claude' })).toEqual({
        plan: { agent: 'claude', model: 'sonnet' },
      });
    });

    it('lets an all pin inherit plannerAgent for plan when other kinds resolve unambiguously', () => {
      const ctx = context({
        claude: { roles: ['planner'], models: ['sonnet'] },
        router: { roles: ['planner', 'implementer'], models: ['sonnet'] },
      });
      expect(resolvePins({ all: { model: 'sonnet' } }, ctx, { plannerAgent: 'claude' })).toEqual({
        plan: { agent: 'claude', model: 'sonnet' },
        implement: { agent: 'router', model: 'sonnet' },
        fix: { model: 'sonnet' },
        integrate_fix: { agent: 'router', model: 'sonnet' },
      });
    });

    it('plannerAgent does not help other kinds of an all pin', () => {
      const ctx = context({ claude: { models: ['sonnet'] }, router: { models: ['sonnet'] } });
      const err = failure({ all: { model: 'sonnet' } }, ctx, { plannerAgent: 'claude' });
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toContain('model "sonnet" is offered by claude, router');
      expect(err.data).toMatchObject({ kind: 'implement', model: 'sonnet' });
    });

    it('a plannerAgent that does not offer the plan model is rejected', () => {
      const ctx = context({ claude: { models: ['opus'] }, router: { models: ['sonnet'] } });
      const err = failure({ plan: { model: 'sonnet' } }, ctx, { plannerAgent: 'claude' });
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toBe('model "sonnet" is not offered by claude');
      expect(err.data).toMatchObject({ kind: 'plan', agent: 'claude', model: 'sonnet' });
    });

    it('a plannerAgent without the planner role is rejected', () => {
      const ctx = context({ worker: { roles: ['implementer'], models: ['sonnet'] } });
      const err = failure({ plan: { model: 'sonnet' } }, ctx, { plannerAgent: 'worker' });
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toBe('agent "worker" lacks the planner role for plan');
      expect(err.data).toMatchObject({ kind: 'plan', agent: 'worker', role: 'planner' });
    });
  });

  describe('fix pins', () => {
    it('rejects an explicit fix agent', () => {
      const err = failure({ fix: { agent: 'router', model: 'ds/a' } }, solo);
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toBe('fix pins accept a model only');
      expect(err.data).toMatchObject({ kind: 'fix' });
    });

    it('drops the agent when all expands into fix, without an error', () => {
      const pins = resolvePins({ all: { agent: 'router', model: 'ds/a' } }, solo);
      expect(pins.fix).toEqual({ model: 'ds/a' });
      expect(pins.implement).toEqual({ agent: 'router', model: 'ds/a' });
    });

    it('accepts a model offered by several agents, stored without an agent', () => {
      const ctx = context({ a: { models: ['shared'] }, b: { models: ['shared'] } });
      expect(resolvePins({ fix: { model: 'shared' } }, ctx)).toEqual({ fix: { model: 'shared' } });
    });

    it('accepts a model offered by one implementer agent only', () => {
      const ctx = context({ a: { models: ['m1'] }, b: { models: ['m2'] } });
      expect(resolvePins({ fix: { model: 'm2' } }, ctx)).toEqual({ fix: { model: 'm2' } });
    });

    it('rejects a model no implementer agent offers when lists are known', () => {
      const err = failure({ fix: { model: 'ds/typo' } }, solo);
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.message).toBe('unknown model "ds/typo"');
      expect(err.data).toMatchObject({ kind: 'fix', model: 'ds/typo' });
    });

    it('ignores agents that cannot implement', () => {
      const ctx = context({
        reviewer: { roles: ['reviewer'], models: ['rev-only'] },
        worker: { roles: ['implementer'], models: ['m'] },
      });
      expect(failure({ fix: { model: 'rev-only' } }, ctx).message).toBe('unknown model "rev-only"');
    });

    it('accepts any model when no implementer agent has a known list', () => {
      const ctx = context({ a: {}, b: {} });
      expect(resolvePins({ fix: { model: 'anything' } }, ctx)).toEqual({ fix: { model: 'anything' } });
    });
  });
});
