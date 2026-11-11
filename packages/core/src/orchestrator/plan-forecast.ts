import type { Complexity, ModelPins, PlanForecast, PlanV1 } from '@orchestra/protocol';
import { autoModelsEnabled, tierOf } from '../agents/model-catalog.ts';
import type { AgentConfig } from '../agents/registry.ts';
import type { SelectInput, Selection } from './model-selector.ts';
import { targetTier } from './model-selector.ts';

export type ForecastContext = {
  pins?: ModelPins;
  agents: (id: string) => AgentConfig | undefined;
  /** roles.implementers order (or every agent), already filtered to the implementer role. */
  implementers: readonly string[];
  /** The agent's reported model list; undefined when it reported none. */
  models: (id: string) => readonly string[] | undefined;
  select: (input: SelectInput) => Selection;
};

type PlanSubtask = PlanV1['subtasks'][number];

function forecastAgent(s: PlanSubtask, ctx: ForecastContext): string | undefined {
  if (ctx.pins?.implement?.agent !== undefined) {
    return ctx.pins.implement.agent;
  }
  if (s.preferredAgent !== undefined && ctx.agents(s.preferredAgent)?.roles.includes('implementer')) {
    return s.preferredAgent;
  }
  if (s.preferredAgent === undefined && s.preferredModel !== undefined) {
    const preferredModel = s.preferredModel;
    const match = ctx.implementers.find((id) => {
      const tiers = ctx.agents(id)?.modelTiers;
      return tiers !== undefined && Object.hasOwn(tiers, preferredModel);
    });
    if (match !== undefined) return match;
  }
  if (ctx.implementers.length === 1) {
    return ctx.implementers[0];
  }
  return undefined;
}

export function forecastPlan(plan: PlanV1, ctx: ForecastContext): PlanForecast[] {
  return plan.subtasks.map((s) => {
    const complexity: Complexity = s.complexity ?? 'medium';
    const agentId = forecastAgent(s, ctx);
    const agent = agentId !== undefined ? ctx.agents(agentId) : undefined;

    if (agentId === undefined || agent === undefined) {
      // A task pin already fixes the model even when agent config/registry is omitted.
      if (ctx.pins?.implement?.model) {
        return {
          key: s.key,
          complexity,
          tier: null,
          model: ctx.pins.implement.model,
          modelSource: 'task',
        };
      }
      const anyAuto = ctx.implementers.some((id) => autoModelsEnabled(ctx.agents(id)));
      return {
        key: s.key,
        complexity,
        tier: anyAuto ? targetTier('implement', complexity, false) : null,
      };
    }

    const sel = ctx.select({
      kind: 'implement',
      agentId,
      agent,
      available: ctx.models(agentId),
      pins: ctx.pins,
      subtask: {
        complexity,
        preferredModel: s.preferredModel,
        reviewRound: 0,
      },
    });

    if (!sel.ok) {
      return { key: s.key, complexity, tier: null };
    }
    if (sel.source === 'auto') {
      return {
        key: s.key,
        complexity,
        tier: targetTier('implement', complexity, false),
        modelSource: 'auto',
      };
    }
    if (sel.model !== null) {
      return {
        key: s.key,
        complexity,
        tier: tierOf(agent, sel.model) ?? null,
        model: sel.model,
        modelSource: sel.source,
      };
    }
    return {
      key: s.key,
      complexity,
      tier: null,
      modelSource: 'default',
    };
  });
}

export function forecastCells(
  s: Pick<PlanSubtask, 'key' | 'complexity'>,
  forecast: readonly PlanForecast[] | undefined,
): { complexity: string; tier: string; model: string } {
  const fc = forecast?.find((f) => f.key === s.key);
  const complexity = fc?.complexity ?? s.complexity ?? 'medium';
  const tier = fc?.tier ?? '—';
  let model: string;
  if (fc?.model) {
    model = `${fc.model} (${fc.modelSource ?? 'default'})`;
  } else if (fc?.modelSource === 'auto') {
    model = `auto (${fc.tier ?? '—'})`;
  } else if (fc?.modelSource === 'default') {
    model = 'default';
  } else {
    model = '—';
  }
  return { complexity, tier, model };
}
