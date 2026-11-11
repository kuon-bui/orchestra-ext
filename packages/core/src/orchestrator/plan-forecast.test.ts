import type { PlanV1 } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '../agents/registry.ts';
import { systemClock } from '../util/clock.ts';
import { ModelSelector } from './model-selector.ts';
import { forecastCells, forecastPlan } from './plan-forecast.ts';
import type { ForecastContext } from './plan-forecast.ts';

const subtask = (
  key: string,
  over: Partial<PlanV1['subtasks'][number]> = {},
): PlanV1['subtasks'][number] => ({
  key,
  title: `Title ${key}`,
  description: `Do ${key}`,
  paths: ['src/a'],
  acceptance: ['ok'],
  dependsOn: [],
  ...over,
});

const planOf = (...subtasks: PlanV1['subtasks'][number][]): PlanV1 => ({
  summary: 'plan',
  subtasks,
});

const agent = (id: string, over: Partial<AgentConfig> = {}): AgentConfig => ({
  id,
  transport: 'acp',
  command: 'agent',
  roles: ['implementer'],
  maxConcurrent: 1,
  ...over,
});

const ctxOf = (
  list: AgentConfig[],
  over: Partial<ForecastContext> & { selector?: ModelSelector } = {},
): ForecastContext => {
  const map = new Map(list.map((a) => [a.id, a]));
  const selector = over.selector ?? new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
  return {
    pins: over.pins,
    agents: over.agents ?? ((id) => map.get(id)),
    implementers: over.implementers ?? list.filter((a) => a.roles.includes('implementer')).map((a) => a.id),
    models: over.models ?? (() => undefined),
    select: over.select ?? ((input) => selector.select(input)),
  };
};

describe('forecastPlan', () => {
  it('a task pin wins and is labelled task', () => {
    const claude = agent('claude', {
      modelTiers: { 'ds/fast': { tier: 'fast' }, 'gemini/quality': { tier: 'quality' } },
    });
    const plan = planOf(subtask('S1', { preferredAgent: 'claude', preferredModel: 'ds/fast' }));
    const fc = forecastPlan(
      plan,
      ctxOf([claude], { pins: { implement: { agent: 'claude', model: 'pin-m' } } }),
    );
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        model: 'pin-m',
        modelSource: 'task',
      },
    ]);
  });

  it('modelByKind shows as config for an agent without modelTiers, tier null', () => {
    const codex = agent('codex', { modelByKind: { implement: 'cfg-m' } });
    const plan = planOf(subtask('S1', { preferredAgent: 'codex' }));
    const fc = forecastPlan(plan, ctxOf([codex]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        model: 'cfg-m',
        modelSource: 'config',
      },
    ]);
  });

  it('a tiered agent without a set model shows auto with the tier from complexity', () => {
    const claude = agent('claude', {
      modelTiers: { 'm-q': { tier: 'quality' } },
    });
    const plan = planOf(subtask('S1', { complexity: 'high', preferredAgent: 'claude' }));
    const fc = forecastPlan(plan, ctxOf([claude]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'high',
        tier: 'quality',
        modelSource: 'auto',
      },
    ]);
  });

  it('preferredModel is ignored for an agent without modelTiers', () => {
    const codex = agent('codex');
    const plan = planOf(subtask('S1', { preferredAgent: 'codex', preferredModel: 'pref-m' }));
    const fc = forecastPlan(plan, ctxOf([codex]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        modelSource: 'default',
      },
    ]);
  });

  it('an agent with only model shows it as default', () => {
    const codex = agent('codex', { model: 'def-m' });
    const plan = planOf(subtask('S1', { preferredAgent: 'codex' }));
    const fc = forecastPlan(plan, ctxOf([codex]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        model: 'def-m',
        modelSource: 'default',
      },
    ]);
  });

  it('missing complexity counts as medium', () => {
    const claude = agent('claude', {
      modelTiers: { 'm-b': { tier: 'balanced' } },
    });
    const plan = planOf(subtask('S1'));
    const fc = forecastPlan(plan, ctxOf([claude]));
    expect(fc[0]?.complexity).toBe('medium');
    expect(fc[0]?.tier).toBe('balanced');
  });

  it('modelTiers {} counts as auto, like the selector', () => {
    const router = agent('9router', { modelTiers: {} });
    const ctx = ctxOf([router], { models: () => ['cc/claude-sonnet-4'] });
    expect(forecastPlan(planOf(subtask('S1', { complexity: 'low' })), ctx)).toEqual([
      {
        key: 'S1',
        complexity: 'low',
        tier: 'fast',
        modelSource: 'auto',
      },
    ]);
    expect(
      forecastPlan(planOf(subtask('S1', { complexity: 'low', preferredModel: 'cc/claude-sonnet-4' })), ctx),
    ).toEqual([
      {
        key: 'S1',
        complexity: 'low',
        tier: 'balanced',
        model: 'cc/claude-sonnet-4',
        modelSource: 'plan',
      },
    ]);
  });

  it('a preferredModel the agent does not report falls to the next level', () => {
    const router = agent('9router', {
      modelTiers: { a: { tier: 'fast' } },
      modelByKind: { implement: 'a' },
    });
    const plan = planOf(subtask('S1', { preferredModel: 'x' }));
    const fc = forecastPlan(plan, ctxOf([router], { models: () => ['a'] }));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: 'fast',
        model: 'a',
        modelSource: 'config',
      },
    ]);
  });

  it('a cooling modelByKind model is not forecast', () => {
    const router = agent('9router', {
      modelTiers: { a: { tier: 'fast' } },
      modelByKind: { implement: 'a' },
    });
    const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
    selector.coolDown('9router', 'a');
    const fc = forecastPlan(planOf(subtask('S1')), ctxOf([router], { models: () => ['a'], selector }));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        modelSource: 'default',
      },
    ]);
  });

  it('tier follows the pinned model, not the complexity', () => {
    const router = agent('9router', { modelTiers: {} });
    const fc = forecastPlan(
      planOf(subtask('S1', { complexity: 'low' })),
      ctxOf([router], { pins: { implement: { agent: '9router', model: 'cx/claude-opus' } } }),
    );
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'low',
        tier: 'quality',
        model: 'cx/claude-opus',
        modelSource: 'task',
      },
    ]);
  });

  it('a preferredAgent without the implementer role is ignored', () => {
    const rev = agent('rev', { roles: ['reviewer'], model: 'r-model' });
    const claude = agent('claude', { model: 'c-model' });
    const fc = forecastPlan(planOf(subtask('S1', { preferredAgent: 'rev' })), ctxOf([rev, claude]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        model: 'c-model',
        modelSource: 'default',
      },
    ]);
  });

  it('preferredModel goes to the implementer whose modelTiers declare it', () => {
    const claude = agent('claude');
    const router = agent('9router', { modelTiers: { 'ds/x': { tier: 'fast' } } });
    const fc = forecastPlan(planOf(subtask('S1', { preferredModel: 'ds/x' })), ctxOf([claude, router]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: 'fast',
        model: 'ds/x',
        modelSource: 'plan',
      },
    ]);
  });

  it('several implementers and no hint give only complexity and tier', () => {
    const claude = agent('claude');
    const router = agent('9router', { modelTiers: { a: { tier: 'fast' } } });
    const fc = forecastPlan(planOf(subtask('S1', { complexity: 'high' })), ctxOf([claude, router]));
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'high',
        tier: 'quality',
      },
    ]);
  });
});

describe('forecastCells', () => {
  it('formats explicit model with modelSource', () => {
    expect(
      forecastCells(subtask('S1', { complexity: 'high' }), [
        { key: 'S1', complexity: 'high', tier: null, model: 'a', modelSource: 'config' },
      ]),
    ).toEqual({ complexity: 'high', tier: '—', model: 'a (config)' });
  });

  it('formats auto source with tier', () => {
    expect(
      forecastCells(subtask('S1', { complexity: 'low' }), [
        { key: 'S1', complexity: 'low', tier: 'fast', modelSource: 'auto' },
      ]),
    ).toEqual({ complexity: 'low', tier: 'fast', model: 'auto (fast)' });
  });

  it('formats default source as default with em-dash tier', () => {
    expect(
      forecastCells(subtask('S1'), [
        { key: 'S1', complexity: 'medium', tier: null, modelSource: 'default' },
      ]),
    ).toEqual({ complexity: 'medium', tier: '—', model: 'default' });
  });

  it('falls back to subtask complexity and em-dashes when forecast is missing', () => {
    expect(forecastCells(subtask('S1'), undefined)).toEqual({
      complexity: 'medium',
      tier: '—',
      model: '—',
    });
    expect(forecastCells(subtask('S1', { complexity: 'high' }), [])).toEqual({
      complexity: 'high',
      tier: '—',
      model: '—',
    });
  });
});
