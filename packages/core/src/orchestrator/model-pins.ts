import { ErrorCodes, OrchestraError, RUN_KINDS } from '@orchestra/protocol';
import type { AgentRole, ModelPin, ModelPins, RunKind } from '@orchestra/protocol';
import type { AgentConfig } from '../agents/registry.ts';

export type RawPin = { agent?: string; model: string };
/** What the user wrote at task creation; `all` stands for every kind but `review`. */
export type RawPins = Partial<Record<RunKind | 'all', RawPin>>;

export type PinContext = {
  agents: (id: string) => AgentConfig | undefined;
  ids: () => string[];
  /** The model list from the agent's last health probe; undefined when it reported none. */
  models: (id: string) => readonly string[] | undefined;
  requireDifferentReviewer: boolean;
};

const ROLE_OF: Record<RunKind, AgentRole> = {
  plan: 'planner',
  review: 'reviewer',
  implement: 'implementer',
  fix: 'implementer',
  integrate_fix: 'implementer',
};

const invalid = (message: string, data: Record<string, unknown>) =>
  new OrchestraError(ErrorCodes.InvalidParams, message, data);

const knownList = (ctx: PinContext, id: string): readonly string[] | undefined => {
  const list = ctx.models(id);
  return list && list.length > 0 ? list : undefined;
};

// Reported models, or the catalogue the user declared when the agent has not reported a list yet.
const offers = (ctx: PinContext, id: string, model: string): boolean => {
  const list = knownList(ctx, id);
  if (list !== undefined) return list.includes(model);
  return Object.hasOwn(ctx.agents(id)?.modelTiers ?? {}, model);
};

/**
 * Validates the pins given at task creation (spec §4) and returns them with every agent resolved, ready to
 * store. Throws `InvalidParams` rather than skipping a pin, so a typo never turns into a silent default.
 */
export function resolvePins(
  raw: RawPins,
  ctx: PinContext,
  options: { plannerAgent?: string } = {},
): ModelPins {
  checkShape(raw);
  const pins: ModelPins = {};
  for (const kind of RUN_KINDS) {
    const explicit = raw[kind];
    if (explicit?.agent !== undefined && kind === 'fix') {
      throw invalid('fix pins accept a model only', { kind });
    }
    const pin = explicit ?? (kind === 'review' ? undefined : raw.all);
    if (!pin) continue;
    // A fix runs on the agent that implemented the subtask, so only its model is kept (also from `all`).
    pins[kind] = kind === 'fix' ? resolveFix(pin.model, ctx) : resolveAgentPin(kind, pin, ctx, options);
  }
  const { implement, review } = pins;
  if (
    ctx.requireDifferentReviewer &&
    implement &&
    review &&
    implement.agent === review.agent &&
    implement.model === review.model
  ) {
    throw invalid(
      `review pin ${review.agent}:${review.model} equals the implement pin: the reviewer must differ`,
      { kind: 'review', agent: review.agent, model: review.model },
    );
  }
  return pins;
}

/**
 * Validates the run kinds a user wants to unpin (`task.continue` `clearModels`, spec §8) against the pins
 * resolved from the same request: InvalidParams, with `{ kinds }`, for a name that is not a run kind and for a
 * kind that is also pinned anew. Returns the kinds once each, in the order given.
 */
export function checkClearModels(clear: unknown, pinned: ModelPins | undefined): RunKind[] {
  if (!Array.isArray(clear)) throw invalid('clearModels must be an array of run kinds', { kinds: [] });
  const known: readonly string[] = RUN_KINDS;
  const unknown = clear.filter((kind) => typeof kind !== 'string' || !known.includes(kind));
  if (unknown.length > 0) throw invalid(`unknown run kind in clearModels: ${unknown.join(', ')}`, { kinds: unknown });
  const kinds = [...new Set(clear as RunKind[])];
  const both = kinds.filter((kind) => pinned?.[kind] !== undefined);
  if (both.length > 0) {
    throw invalid(`clearModels and models both name ${both.join(', ')}`, { kinds: both });
  }
  return kinds;
}

// The pins arrive over RPC unchecked: a wrong shape is the caller's error, not a crash.
function checkShape(raw: unknown): void {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(raw)) throw invalid('models must be an object of pins by run kind', {});
  const allowed: readonly string[] = [...RUN_KINDS, 'all'];
  for (const [kind, pin] of Object.entries(raw)) {
    if (!allowed.includes(kind)) throw invalid(`unknown pin kind "${kind}"`, { kind });
    if (
      !isObject(pin) ||
      typeof pin['model'] !== 'string' ||
      pin['model'] === '' ||
      (pin['agent'] !== undefined && (typeof pin['agent'] !== 'string' || pin['agent'] === ''))
    ) {
      throw invalid(`pin "${kind}" needs a model and, optionally, an agent`, { kind });
    }
  }
}

function resolveAgentPin(
  kind: RunKind,
  pin: RawPin,
  ctx: PinContext,
  options: { plannerAgent?: string },
): ModelPin {
  const { model } = pin;
  const chosen = pin.agent ?? (kind === 'plan' ? options.plannerAgent : undefined);
  const agent = chosen ?? soleOffer(kind, model, ctx);
  const config = ctx.agents(agent);
  if (!config) throw invalid(`unknown agent "${agent}"`, { kind, agent });
  const role = ROLE_OF[kind];
  if (!config.roles.includes(role)) {
    throw invalid(`agent "${agent}" lacks the ${role} role for ${kind}`, { kind, agent, role });
  }
  const list = knownList(ctx, agent);
  if (chosen !== undefined && list && !list.includes(model)) {
    throw invalid(`model "${model}" is not offered by ${agent}`, { kind, agent, model });
  }
  return { agent, model };
}

function soleOffer(kind: RunKind, model: string, ctx: PinContext): string {
  const role = ROLE_OF[kind];
  const agents = ctx
    .ids()
    .filter((id) => ctx.agents(id)?.roles.includes(role) && offers(ctx, id, model));
  if (agents.length === 0) throw invalid(`unknown model "${model}"`, { kind, model });
  if (agents.length > 1) {
    throw invalid(`model "${model}" is offered by ${agents.join(', ')}: write <agent>:<model>`, {
      kind,
      model,
      agents,
    });
  }
  return agents[0] as string;
}

// The agent is whichever implemented the subtask, which is not known yet: the model must suit at least one.
function resolveFix(model: string, ctx: PinContext): ModelPin {
  const listed = ctx
    .ids()
    .filter((id) => ctx.agents(id)?.roles.includes('implementer') && knownList(ctx, id));
  if (listed.length > 0 && !listed.some((id) => offers(ctx, id, model))) {
    throw invalid(`unknown model "${model}"`, { kind: 'fix', model });
  }
  return { model };
}
