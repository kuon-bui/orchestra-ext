import React from 'react';
import type { AgentInfo, AgentModelInfo, AgentRole, ModelPin } from '@orchestra/protocol';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

/**
 * What the picker holds: undefined for "default agent"; `{ agent, model: '' }` for an agent with its default model
 * (no model pinned); `{ agent, model }` for a pinned model. Only the last one is a pin the core accepts.
 */
export type PickerValue = ModelPin | undefined;

export type HealthKind = 'healthy' | 'unknown' | 'unhealthy';

/** `unknown` is not `unhealthy`: the agent was never checked (the core says so with `authenticated: 'unknown'`). */
export function healthKindOf(agent: AgentInfo): HealthKind {
  const h = agent.health;
  if (h.ready || h.installOnLaunch) return 'healthy';
  return h.authenticated === 'unknown' ? 'unknown' : 'unhealthy';
}

/**
 * The agents the picker offers for a role: healthy ones first, then the ones never checked. An unhealthy agent is
 * left out, unless it is `keep` (what is already chosen stays visible).
 */
export function selectableAgents(agents: AgentInfo[], role: AgentRole, keep?: string): AgentInfo[] {
  const withRole = agents.filter((a) => a.roles.includes(role));
  const ofKind = (kind: HealthKind) => withRole.filter((a) => healthKindOf(a) === kind);
  return [
    ...ofKind('healthy'),
    ...ofKind('unknown'),
    ...withRole.filter((a) => healthKindOf(a) === 'unhealthy' && a.id === keep),
  ];
}

/**
 * The value after another agent was chosen: its model starts on `model` (the default when empty). An empty id is the
 * default agent.
 */
export function pickAgent(value: PickerValue, agentId: string, model = ''): PickerValue {
  if (agentId === '') return undefined;
  return value?.agent === agentId ? value : { agent: agentId, model };
}

/** Whether any agent offers a model to pin (an older core lists none, and then there is nothing to pin). */
export function hasPinnableModels(agents: AgentInfo[]): boolean {
  return agents.some((a) => (a.models?.length ?? 0) > 0 && healthKindOf(a) !== 'unhealthy');
}

/** The value after another model was chosen; an empty id is the agent's default model. */
export function pickModel(value: PickerValue, modelId: string): PickerValue {
  return value?.agent === undefined ? undefined : { agent: value.agent, model: modelId };
}

/** The pin the core takes from a picker value: only a chosen model is one. */
export function pinOf(value: PickerValue): ModelPin | undefined {
  return value?.model ? value : undefined;
}

export const modelLabel = (m: Pick<AgentModelInfo, 'id' | 'tier'>): string =>
  m.tier ? `${m.id} (${m.tier})` : m.id;

const SELECT_CLASS =
  'w-full min-w-0 px-2 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-blue-500';

/**
 * An agent select and, under it, a select of that agent's models with their tier. The first option of each is the
 * default, which leaves the choice (and so the pin) out. An agent the core lists without models (an older core)
 * gets no model select.
 */
export function AgentModelPicker({
  agents,
  role,
  value,
  onChange,
  t,
  name = 'picker',
  requireModel = false,
  defaultModelLabel,
}: {
  agents: AgentInfo[];
  role: AgentRole;
  value: PickerValue;
  onChange: (pin: PickerValue) => void;
  t: TranslationDict;
  /** Names the two selects in the test ids. */
  name?: string;
  /**
   * For a picker whose only output is a model pin: only agents that list models are offered, choosing one picks its
   * first model, and there is no "default model" option, so an agent alone (which would pin nothing) cannot be chosen.
   */
  requireModel?: boolean;
  /** Replaces "(Default model)" when choosing no model keeps a model the core already holds. */
  defaultModelLabel?: string;
}): React.ReactElement {
  const choices = selectableAgents(agents, role, value?.agent).filter(
    (a) => !requireModel || (a.models?.length ?? 0) > 0,
  );
  const firstModel = (agentId: string) =>
    requireModel ? choices.find((a) => a.id === agentId)?.models?.[0]?.id : '';
  const models = choices.find((a) => a.id === value?.agent)?.models ?? [];

  return (
    <div className="grid min-w-0 grid-cols-1 gap-1.5">
      <select
        aria-label={t.pickerAgentLabel}
        value={value?.agent ?? ''}
        onChange={(e) => onChange(pickAgent(value, e.target.value, firstModel(e.target.value)))}
        data-testid={TESTIDS.agentPicker(name)}
        className={SELECT_CLASS}
      >
        <option value="">{t.pickerDefaultAgent}</option>
        {choices.map((a) => (
          <option key={a.id} value={a.id}>
            {`${a.id} (${a.transport})${healthKindOf(a) === 'unknown' ? ` - ${t.pickerHealthUnknown}` : ''}`}
          </option>
        ))}
      </select>
      {models.length > 0 && (
        <select
          aria-label={t.pickerModelLabel}
          value={value?.model ?? ''}
          onChange={(e) => onChange(pickModel(value, e.target.value))}
          data-testid={TESTIDS.modelPicker(name)}
          className={SELECT_CLASS}
        >
          {!requireModel && <option value="">{defaultModelLabel ?? t.pickerDefaultModel}</option>}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {modelLabel(m)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
