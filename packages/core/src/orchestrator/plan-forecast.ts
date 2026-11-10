import type { Complexity, ModelPins, ModelTier, PlanForecast, PlanV1 } from '@orchestra/protocol';
import type { AgentConfig } from '../agents/registry.ts';
import { targetTier } from './model-selector.ts';

export function forecastPlan(
  plan: PlanV1,
  ctx: {
    pins?: ModelPins;
    agents: (id: string) => AgentConfig | undefined;
    implementers: readonly string[];
  },
): PlanForecast[] {
  return plan.subtasks.map((s) => {
    const complexity: Complexity = s.complexity ?? 'medium';
    const agentId =
      ctx.pins?.implement?.agent ??
      s.preferredAgent ??
      (ctx.implementers.length === 1 ? ctx.implementers[0] : undefined);
    const agent = agentId ? ctx.agents(agentId) : undefined;

    const hasTiers =
      (agent?.modelTiers && Object.keys(agent.modelTiers).length > 0) ||
      (agentId === undefined &&
        ctx.implementers.some((id) => {
          const c = ctx.agents(id);
          return c?.modelTiers && Object.keys(c.modelTiers).length > 0;
        }));

    const tier: ModelTier | null = hasTiers ? targetTier('implement', complexity, false) : null;

    const pinnedModel = ctx.pins?.implement?.model;
    if (pinnedModel) {
      return {
        key: s.key,
        complexity,
        tier,
        model: pinnedModel,
        modelSource: 'task',
      };
    }

    if (s.preferredModel && hasTiers) {
      return {
        key: s.key,
        complexity,
        tier,
        model: s.preferredModel,
        modelSource: 'plan',
      };
    }

    if (agent?.modelByKind?.implement) {
      return {
        key: s.key,
        complexity,
        tier,
        model: agent.modelByKind.implement,
        modelSource: 'config',
      };
    }

    if (hasTiers) {
      return {
        key: s.key,
        complexity,
        tier,
        modelSource: 'auto',
      };
    }

    if (agent?.model) {
      return {
        key: s.key,
        complexity,
        tier,
        model: agent.model,
        modelSource: 'default',
      };
    }

    return {
      key: s.key,
      complexity,
      tier,
    };
  });
}
