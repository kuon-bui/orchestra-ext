import type { Complexity, ModelPins, ModelSource, ModelTier, RunKind } from '@orchestra/protocol';
import type { AgentConfig } from '../agents/registry.ts';
import type { RunFailure } from './failure-policy.ts';
import { autoModelsEnabled, providerOf, tierOf } from '../agents/model-catalog.ts';
import type { Clock } from '../util/clock.ts';

export type SelectInput = {
  kind: RunKind;
  agentId: string;
  agent: Pick<AgentConfig, 'model' | 'modelTiers' | 'modelByKind'>;
  available?: readonly string[];
  pins?: ModelPins;
  subtask?: { complexity?: Complexity; preferredModel?: string; reviewRound: number };
  previousModel?: string | null;
  previousModelSource?: ModelSource;
  escalate?: boolean;
  avoidProvider?: string;
  avoidPair?: { agentId: string; model: string | null };
  exclude?: readonly string[];
  activeRunsByModel?: (agentId: string, model: string) => number;
};

export type Selection =
  | { ok: true; model: string | null; source: ModelSource; ignoredPreferredModel?: string }
  | { ok: false; reason: 'pair_conflict' };

export type SwitchTargetSelection =
  | { ok: true; model: string | null; source: ModelSource; ignoredPreferredModel?: string }
  | { ok: false; reason: 'pair_conflict' | 'no_target' };

export const targetTier = (
  kind: RunKind,
  complexity: Complexity | undefined,
  escalate: boolean,
  previousTier?: ModelTier,
): ModelTier => {
  if (kind === 'plan' || kind === 'integrate_fix') {
    return 'quality';
  }
  if (kind === 'fix' && escalate) {
    const base = previousTier ?? 'balanced';
    if (base === 'fast') return 'balanced';
    return 'quality';
  }
  if (kind === 'review') {
    if (complexity === 'high') return 'quality';
    return 'balanced';
  }
  if (complexity === 'low') return 'fast';
  if (complexity === 'high') return 'quality';
  return 'balanced';
};

function tierOrder(target: ModelTier): ModelTier[] {
  switch (target) {
    case 'quality':
      return ['quality', 'balanced', 'fast'];
    case 'balanced':
      return ['balanced', 'quality', 'fast'];
    case 'fast':
      return ['fast', 'balanced', 'quality'];
  }
}

/** Spec section 6.3: model switches allowed per `(taskId, subtaskId | null, kind)`. */
export const MAX_MODEL_SWITCHES = 3;

export type SwitchKey = { taskId: string; subtaskId: string | null; kind: RunKind };

const switchKeyOf = (key: SwitchKey) => `${key.taskId}:${key.subtaskId ?? 'task'}:${key.kind}`;

export class ModelSelector {
  private readonly clock: Pick<Clock, 'now'>;
  private readonly cooldownMsFn: () => number;
  private readonly cooldowns = new Map<string, number>();
  private readonly switchCounts = new Map<string, number>();

  constructor(opts: { clock: Pick<Clock, 'now'>; cooldownMs: () => number }) {
    this.clock = opts.clock;
    this.cooldownMsFn = opts.cooldownMs;
  }

  coolDown(agentId: string, model: string): void {
    const key = `${agentId}:${model}`;
    this.cooldowns.set(key, this.clock.now() + this.cooldownMsFn());
  }

  cooldownUntil(agentId: string, model: string): number | undefined {
    const key = `${agentId}:${model}`;
    const until = this.cooldowns.get(key);
    if (until === undefined) return undefined;
    if (until <= this.clock.now()) {
      this.cooldowns.delete(key);
      return undefined;
    }
    return until;
  }

  private isCoolingDown(agentId: string, model: string): boolean {
    return this.cooldownUntil(agentId, model) !== undefined;
  }

  /**
   * Spec section 6.3: a run with a model that failed on it (`model_failed`) or upstream (`rate_limited`)
   * puts the pair into cooldown, whether or not a switch follows and whatever the model's source. Other
   * failures (`model_unsupported` is one) never do.
   */
  noteFailure(failure: RunFailure, agentId: string, model: string | null | undefined): void {
    if (model && (failure === 'model_failed' || failure === 'rate_limited')) this.coolDown(agentId, model);
  }

  /** Whether the key still has a model switch left; `consumeSwitch` spends one. */
  canSwitch(key: SwitchKey): boolean {
    return (this.switchCounts.get(switchKeyOf(key)) ?? 0) < MAX_MODEL_SWITCHES;
  }

  consumeSwitch(key: SwitchKey): boolean {
    const k = switchKeyOf(key);
    const count = this.switchCounts.get(k) ?? 0;
    if (count >= MAX_MODEL_SWITCHES) {
      return false;
    }
    this.switchCounts.set(k, count + 1);
    return true;
  }

  selectSwitchTarget(input: SelectInput): SwitchTargetSelection {
    const sel = this.select(input);
    if (!sel.ok) return sel;
    if (sel.model === null) {
      const def = input.agent.model;
      if (!def || input.exclude?.includes(def)) {
        return { ok: false, reason: 'no_target' };
      }
    }
    return sel;
  }

  select(input: SelectInput): Selection {
    const isExcluded = (m: string) => input.exclude?.includes(m) === true;
    const isCooling = (m: string) => this.isCoolingDown(input.agentId, m);
    const conflictsWithAvoidPair = (m: string | null) =>
      input.avoidPair !== undefined &&
      input.avoidPair.agentId === input.agentId &&
      (input.avoidPair.model === m || m === null);

    let ignoredPreferredModel: string | undefined;

    // 1. Task pin
    const pin = input.pins?.[input.kind];
    if (pin && (!pin.agent || pin.agent === input.agentId)) {
      if (conflictsWithAvoidPair(pin.model)) {
        return { ok: false, reason: 'pair_conflict' };
      }
      return { ok: true, model: pin.model, source: 'task' };
    }

    // Fix without escalate keeps previousModel
    if (input.kind === 'fix' && !input.escalate && input.previousModel !== undefined) {
      if (input.previousModel === null) {
        const def = input.agent.model;
        if (!def || (!isExcluded(def) && !isCooling(def))) {
          if (conflictsWithAvoidPair(null)) {
            return { ok: false, reason: 'pair_conflict' };
          }
          return { ok: true, model: null, source: input.previousModelSource ?? 'default' };
        }
      } else if (!isExcluded(input.previousModel) && !isCooling(input.previousModel)) {
        if (!conflictsWithAvoidPair(input.previousModel)) {
          return {
            ok: true,
            model: input.previousModel,
            source: input.previousModelSource ?? (autoModelsEnabled(input.agent) ? 'auto' : 'default'),
          };
        }
      }
    }

    // 2. Plan preferredModel
    if (input.subtask?.preferredModel) {
      if (!autoModelsEnabled(input.agent)) {
        ignoredPreferredModel = input.subtask.preferredModel;
      } else if (input.kind === 'implement' || input.kind === 'fix') {
        const pref = input.subtask.preferredModel;
        const available = input.available;
        const isAvail = available ? available.includes(pref) : true;
        if (isAvail && !isExcluded(pref) && !isCooling(pref) && !conflictsWithAvoidPair(pref)) {
          return { ok: true, model: pref, source: 'plan' };
        }
      }
    }

    // 3. Config modelByKind
    const cfgModel = input.agent.modelByKind?.[input.kind];
    if (cfgModel) {
      const isAvail = input.available ? input.available.includes(cfgModel) : true;
      if (isAvail && !isExcluded(cfgModel) && !isCooling(cfgModel) && !conflictsWithAvoidPair(cfgModel)) {
        return {
          ok: true,
          model: cfgModel,
          source: 'config',
          ...(ignoredPreferredModel ? { ignoredPreferredModel } : {}),
        };
      }
    }

    // 4. Auto suggestion (only when modelTiers defined)
    if (autoModelsEnabled(input.agent)) {
      const allCandidateModels: string[] = [];
      if (input.available) {
        for (const m of input.available) {
          if (!allCandidateModels.includes(m)) allCandidateModels.push(m);
        }
      } else {
        if (input.agent.modelTiers) {
          for (const m of Object.keys(input.agent.modelTiers)) {
            if (!allCandidateModels.includes(m)) allCandidateModels.push(m);
          }
        }
        if (input.agent.model && !allCandidateModels.includes(input.agent.model)) {
          allCandidateModels.push(input.agent.model);
        }
      }

      const usable = allCandidateModels.filter(
        (m) =>
          tierOf(input.agent, m) !== undefined &&
          !isExcluded(m) &&
          !isCooling(m) &&
          !conflictsWithAvoidPair(m),
      );

      const prevTier = input.previousModel ? tierOf(input.agent, input.previousModel) : undefined;
      const target = targetTier(
        input.kind,
        input.subtask?.complexity,
        input.escalate ?? false,
        prevTier,
      );
      const searchOrder = tierOrder(target);

      for (const tier of searchOrder) {
        const inTier = usable.filter((m) => tierOf(input.agent, m) === tier);
        if (inTier.length > 0) {
          inTier.sort((a, b) => {
            if (input.kind === 'review' && input.avoidProvider) {
              const aAvoid = providerOf(input.agentId, a, input.agent) === input.avoidProvider ? 1 : 0;
              const bAvoid = providerOf(input.agentId, b, input.agent) === input.avoidProvider ? 1 : 0;
              if (aAvoid !== bAvoid) return aAvoid - bAvoid;
            }
            if (input.activeRunsByModel) {
              const aRuns = input.activeRunsByModel(input.agentId, a);
              const bRuns = input.activeRunsByModel(input.agentId, b);
              if (aRuns !== bRuns) return aRuns - bRuns;
            }
            const tierKeys = Object.keys(input.agent.modelTiers ?? {});
            const aIdx = tierKeys.indexOf(a);
            const bIdx = tierKeys.indexOf(b);
            if (aIdx !== -1 && bIdx !== -1 && aIdx !== bIdx) return aIdx - bIdx;
            if (aIdx !== -1 && bIdx === -1) return -1;
            if (aIdx === -1 && bIdx !== -1) return 1;
            return 0;
          });

          return {
            ok: true,
            model: inTier[0]!,
            source: 'auto',
            ...(ignoredPreferredModel ? { ignoredPreferredModel } : {}),
          };
        }
      }
    }

    // 5. Default
    const defaultModel = input.agent.model ?? null;
    if (defaultModel !== null) {
      if (isExcluded(defaultModel) || isCooling(defaultModel)) {
        if (conflictsWithAvoidPair(null)) {
          return { ok: false, reason: 'pair_conflict' };
        }
        return {
          ok: true,
          model: null,
          source: 'default',
          ...(ignoredPreferredModel ? { ignoredPreferredModel } : {}),
        };
      }
    }
    if (conflictsWithAvoidPair(defaultModel)) {
      return { ok: false, reason: 'pair_conflict' };
    }
    return {
      ok: true,
      model: defaultModel,
      source: 'default',
      ...(ignoredPreferredModel ? { ignoredPreferredModel } : {}),
    };
  }
}
