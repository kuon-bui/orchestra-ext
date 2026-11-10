import type { PlanV1 } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '../agents/registry.ts';
import { forecastPlan } from './plan-forecast.ts';

const subtask = (key: string, over: Partial<PlanV1['subtasks'][number]> = {}): PlanV1['subtasks'][number] => ({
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

describe('forecastPlan', () => {
  it('a task pin wins and is labelled task', () => {
    const agents = new Map<string, AgentConfig>([
      [
        'claude',
        agent('claude', {
          modelTiers: { 'ds/fast': { tier: 'fast' }, 'gemini/quality': { tier: 'quality' } },
        }),
      ],
    ]);
    const plan = planOf(subtask('S1', { preferredAgent: 'claude', preferredModel: 'ds/fast' }));
    const fc = forecastPlan(plan, {
      pins: { implement: { agent: 'claude', model: 'pin-m' } },
      agents: (id) => agents.get(id),
      implementers: ['claude'],
    });
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: 'balanced',
        model: 'pin-m',
        modelSource: 'task',
      },
    ]);
  });

  it('modelByKind shows as config for an agent without modelTiers, tier null', () => {
    const agents = new Map<string, AgentConfig>([
      ['codex', agent('codex', { modelByKind: { implement: 'cfg-m' } })],
    ]);
    const plan = planOf(subtask('S1', { preferredAgent: 'codex' }));
    const fc = forecastPlan(plan, {
      agents: (id) => agents.get(id),
      implementers: ['codex'],
    });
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
    const agents = new Map<string, AgentConfig>([
      [
        'claude',
        agent('claude', {
          modelTiers: { 'm-q': { tier: 'quality' } },
        }),
      ],
    ]);
    const plan = planOf(subtask('S1', { complexity: 'high', preferredAgent: 'claude' }));
    const fc = forecastPlan(plan, {
      agents: (id) => agents.get(id),
      implementers: ['claude'],
    });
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
    const agents = new Map<string, AgentConfig>([
      ['codex', agent('codex')],
    ]);
    const plan = planOf(subtask('S1', { preferredAgent: 'codex', preferredModel: 'pref-m' }));
    const fc = forecastPlan(plan, {
      agents: (id) => agents.get(id),
      implementers: ['codex'],
    });
    expect(fc).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
      },
    ]);
  });

  it('an agent with only model shows it as default', () => {
    const agents = new Map<string, AgentConfig>([
      ['codex', agent('codex', { model: 'def-m' })],
    ]);
    const plan = planOf(subtask('S1', { preferredAgent: 'codex' }));
    const fc = forecastPlan(plan, {
      agents: (id) => agents.get(id),
      implementers: ['codex'],
    });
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
    const agents = new Map<string, AgentConfig>([
      [
        'claude',
        agent('claude', {
          modelTiers: { 'm-b': { tier: 'balanced' } },
        }),
      ],
    ]);
    const plan = planOf(subtask('S1'));
    const fc = forecastPlan(plan, {
      agents: (id) => agents.get(id),
      implementers: ['claude'],
    });
    expect(fc[0]?.complexity).toBe('medium');
    expect(fc[0]?.tier).toBe('balanced');
  });
});
