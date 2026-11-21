import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentConfigV1, AgentInfo, AgentRole, HealthStatus } from '@orchestra/protocol';
import type { EventPublisher } from '../store/event-publisher.ts';
import { systemClock } from '../util/clock.ts';
import type { Logger } from '../util/log.ts';
import type { Clock } from '../util/clock.ts';
import { isSeaBinary } from '../util/sea.ts';
import { which } from '../util/which.ts';
import { AcpAdapter } from './acp/acp-adapter.ts';
import { AGY_HINT, AGY_SESSION_MODES, resolveAgyCommand } from './agy-executable.ts';
import { defaultClaudeDeps, prepareClaudeEnv } from './claude-executable.ts';
import { EMBEDDED_ADAPTERS } from './embedded-adapters.ts';
import { HeadlessAdapter } from './headless/index.ts';
import { providerOf, tierOf } from './model-catalog.ts';
import type { AgentAdapter, InstallStatus, PrepareContext, PreparedEnv, PrepareMode } from './types.ts';

export type AgentConfig = {
  id: string;
  /** `headless` agents are CLIs run once per prompt (reviewers only); see `HeadlessAdapter`. */
  transport: 'acp' | 'headless';
  /** Executable name (resolved on PATH) or absolute path. */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  roles: AgentRole[];
  /** Headless only: roles removed from the configured list because headless agents only review. */
  droppedRoles?: AgentRole[];
  /** Headless only: how the CLI prints its answer. */
  output?: AgentConfigV1['output'];
  /** Headless only: dotted path to the final answer in the JSON output. */
  answerPath?: string;
  /** Headless only: arguments for the health check; a health check never sends a prompt. */
  healthArgs?: string[];
  idleTimeoutSec?: number;
  hardTimeoutSec?: number;
  maxConcurrent: number;
  model?: string;
  modelTiers?: AgentConfigV1['modelTiers'];
  modelByKind?: AgentConfigV1['modelByKind'];
  /** sessionModes passed through for PermissionBroker; changes affect launchKey (health stale). */
  sessionModes?: AgentConfigV1['sessionModes'];
  /** Shown with a failed health check when the agent is installed but did not answer `initialize`. */
  hint?: string;
  /** True when repo layer configured command/args/env without trust approval. */
  untrusted?: boolean;
  /**
   * Built-in launches only: extra env computed right before each launch (and health check) from the
   * configured `env`, such as `CLAUDE_CODE_EXECUTABLE` for claude-agent-acp. A `problem` makes the
   * health check report the agent not ready without launching it. `ctx.mode` tells a health probe, an explicit
   * check and a launch apart: only a launch may wait for an install, and a probe never starts one.
   */
  prepareEnv?: (agentEnv: Record<string, string>, ctx: PrepareContext) => Promise<PreparedEnv>;
};

/** Spec §5: the adapter probe is bounded so a hung agent cannot stall the workspace opening. */
export const HEALTH_TIMEOUT_MS = 15_000;

const CORE_PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Spec §5: the ACP adapters ship pinned with core and are never fetched with `npx …@latest`. The
 * package's own `node_modules/.bin` wins; a bare name falls back to PATH.
 */
export function resolveBundledBin(bin: string, packageDir: string = CORE_PACKAGE_DIR): string {
  return which(path.join(packageDir, 'node_modules', '.bin', bin)) ?? bin;
}

export type BundledAdapterOptions = {
  /** Default: `isSeaBinary`. */
  isSea?: () => boolean;
  /** The core binary inside a SEA. Default: `process.execPath`. */
  execPath?: string;
};

/**
 * Where an adapter bin runs from: (a) inside the single executable, the adapter embedded in it
 * (`<core> adapter <bin>`); (b) core's `node_modules/.bin`; (c) the bare name on PATH.
 */
export function resolveBundledAdapter(
  bin: string,
  packageDir: string = CORE_PACKAGE_DIR,
  options: BundledAdapterOptions = {},
): { command: string; args?: string[] } {
  if (Object.hasOwn(EMBEDDED_ADAPTERS, bin) && (options.isSea ?? isSeaBinary)()) {
    return { command: options.execPath ?? process.execPath, args: ['adapter', bin] };
  }
  return { command: resolveBundledBin(bin, packageDir) };
}

export function builtinAgents(
  packageDir: string = CORE_PACKAGE_DIR,
  options: BundledAdapterOptions = {},
): AgentConfig[] {
  return [
    {
      id: 'claude',
      transport: 'acp',
      ...resolveBundledAdapter('claude-agent-acp', packageDir, options),
      roles: ['planner', 'implementer', 'reviewer'],
      maxConcurrent: 2,
      hint: 'Sign in to Claude Code (run `claude` once and log in)',
      prepareEnv: (agentEnv, ctx) => prepareClaudeEnv(agentEnv, defaultClaudeDeps(ctx.log), ctx),
    },
    {
      id: 'codex',
      transport: 'acp',
      ...resolveBundledAdapter('codex-acp', packageDir, options),
      roles: ['implementer', 'reviewer'],
      maxConcurrent: 2,
      sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
      hint: 'Install Codex CLI and run `codex login`',
    },
    {
      // Not bundled: the user's Antigravity CLI. Never `auto` mode, never --dangerously-skip-permissions.
      id: 'agy',
      transport: 'acp',
      command: resolveAgyCommand(),
      args: ['acp'],
      roles: ['implementer', 'reviewer'],
      maxConcurrent: 2,
      sessionModes: { ...AGY_SESSION_MODES },
      hint: AGY_HINT,
    },
  ];
}

/**
 * Agents whose health probe is costly (agy: a probe opens a real session, which leaves a conversation behind).
 * A probe without explicit ids skips them unless `wanted` says something uses them.
 */
export const ON_DEMAND_PROBE: ReadonlySet<string> = new Set(['agy']);

export type AgentRegistryOptions = {
  healthTimeoutMs?: number;
  /** Makes `agent.health_changed` durable (appended in a transaction, emitted after commit). */
  publisher?: EventPublisher;
  clock?: Pick<Clock, 'now'>;
  /** For misuse worth seeing (a slot released but never acquired); `info` for launch preparation. */
  logger?: Pick<Logger, 'warn'> & Partial<Pick<Logger, 'info'>>;
  /** Replaces the real adapter probe (tests must never spawn real agents for health). */
  probe?: (config: AgentConfig) => Promise<HealthStatus>;
  /** Whether an `ON_DEMAND_PROBE` agent is in use or configured; without it such agents are not probed by default. */
  wanted?: (id: string) => boolean;
};

type HealthEntry = {
  health: HealthStatus;
  /** Config changed since the probe: not served as current, kept only to detect a change on re-probe. */
  stale: boolean;
};

const UNKNOWN_HEALTH: HealthStatus = {
  ready: false,
  installed: false,
  authenticated: 'unknown',
  detail: 'health not checked yet',
};

/** `unknown` is not `unhealthy`: nothing is known (never probed, or the config changed since). */
export type HealthState = 'healthy' | 'unhealthy' | 'unknown';

/** Spec §4.1: shown with a headless agent's health when configured roles were dropped. */
const droppedRolesNote = (config: AgentConfig): string | undefined =>
  config.transport === 'headless' && config.droppedRoles && config.droppedRoles.length > 0
    ? `headless agents only review; ignored roles: ${config.droppedRoles.join(', ')}`
    : undefined;

const hintWithNote = (hint: string | undefined, note: string | undefined): { hint?: string } => {
  const joined = hint && note ? `${hint}; ${note}` : (hint ?? note);
  return joined ? { hint: joined } : {};
};

// Fields that decide whether the cached health still describes the agent (roles and capacity do not).
const launchKey = (c: AgentConfig): string =>
  JSON.stringify([
    c.transport,
    c.command,
    c.args,
    c.env,
    c.sessionModes,
    c.hint,
    c.untrusted === true,
    c.output,
    c.answerPath,
    c.healthArgs,
    c.idleTimeoutSec,
    c.hardTimeoutSec,
    c.droppedRoles,
  ]);

const sameHealth = (a: HealthStatus, b: HealthStatus): boolean =>
  a.ready === b.ready && a.detail === b.detail && a.hint === b.hint;

/**
 * The configured agents, their adapters, a health cache and the per-agent active-run counters.
 *
 * Health is probed once per agent on first use (`ensureHealth`) and then served from the cache until
 * `refreshHealth` or a config change; selection code reads `isHealthy` and never probes by itself.
 */
export class AgentRegistry {
  private readonly configs = new Map<string, AgentConfig>();
  private readonly adapterMap = new Map<string, AgentAdapter>();
  private readonly healthTimeoutMs: number;
  private readonly publisher?: EventPublisher;
  private readonly clock: Pick<Clock, 'now'>;
  private readonly logger?: Pick<Logger, 'warn'> & Partial<Pick<Logger, 'info'>>;
  private readonly probeOverride?: AgentRegistryOptions['probe'];
  private readonly wanted?: AgentRegistryOptions['wanted'];
  private readonly entries = new Map<string, HealthEntry>();
  private readonly probing = new Map<string, Promise<HealthStatus>>();
  /** Bumped when an agent's config changes so a probe of the old config cannot fill the cache. */
  private readonly generations = new Map<string, number>();
  private readonly active = new Map<string, number>();
  private cooldownView?: (agentId: string, model: string) => number | undefined;

  constructor(configs: AgentConfig[], options: AgentRegistryOptions = {}) {
    this.healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    this.publisher = options.publisher;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.probeOverride = options.probe;
    this.wanted = options.wanted;
    assertUniqueIds(configs);
    for (const config of configs) this.install(config);
  }

  ids(): string[] {
    return [...this.configs.keys()];
  }

  config(id: string): AgentConfig | undefined {
    return this.configs.get(id);
  }

  /**
   * The adapters by agent id, in the shape `RunManager` takes. The map is live: `update` changes it in
   * place, so a holder sees added, removed and replaced adapters (sessions already open keep theirs).
   */
  adapters(): Map<string, AgentAdapter> {
    return this.adapterMap;
  }

  /**
   * Applies a new agent list (config reload): adds, removes and replaces agents. Counters of running
   * sessions are untouched. An agent whose launch settings changed loses its cached health.
   */
  update(configs: AgentConfig[]): void {
    assertUniqueIds(configs);
    const next = new Set(configs.map((c) => c.id));
    for (const id of this.ids()) {
      if (next.has(id)) continue;
      this.configs.delete(id);
      this.adapterMap.delete(id);
      this.entries.delete(id);
      this.probing.delete(id);
      this.bump(id);
    }
    for (const config of configs) {
      const previous = this.configs.get(config.id);
      if (!previous) {
        this.install(config);
        continue;
      }
      this.configs.set(config.id, config);
      if (launchKey(previous) === launchKey(config)) continue;
      this.adapterMap.delete(config.id);
      this.adapterMap.set(config.id, this.adapterFor(config));
      const entry = this.entries.get(config.id);
      if (entry) entry.stale = true;
      this.probing.delete(config.id);
      this.bump(config.id);
    }
  }

  /** Cached health, or undefined when it was never probed or the agent's config changed since. */
  cachedHealth(id: string): HealthStatus | undefined {
    const entry = this.entries.get(id);
    return entry && !entry.stale ? entry.health : undefined;
  }

  /**
   * Healthy means a ready cached probe and a trusted configuration. Unknown (never probed, or the launch
   * settings changed since) is told apart from unhealthy so that callers never act on missing information.
   * Never probes.
   */
  healthState(id: string): HealthState {
    const config = this.configs.get(id);
    if (!config || config.untrusted) return 'unhealthy';
    const health = this.cachedHealth(id);
    if (!health) return 'unknown';
    return health.ready || health.installOnLaunch === true ? 'healthy' : 'unhealthy';
  }

  /**
   * `installOnLaunch` (the one-time Claude Code download is still to come) counts as healthy: only a launch
   * downloads, so a run must be able to pick the agent. That run waits for the download.
   */
  isHealthy(id: string): boolean {
    return this.healthState(id) === 'healthy';
  }

  /** The agents a probe without explicit ids covers: all, except on-demand agents nothing wants. */
  private defaultProbeIds(): string[] {
    return this.ids().filter((id) => !ON_DEMAND_PROBE.has(id) || this.wanted?.(id) === true);
  }

  /**
   * Whether a default `ensureHealth` would have something to probe: some agent it covers has unknown health.
   * An on-demand agent nothing wants stays unknown on purpose and does not count.
   */
  needsProbe(): boolean {
    return this.defaultProbeIds().some((id) => this.healthState(id) === 'unknown');
  }

  /**
   * Probes the given agents (default: all but unwanted on-demand ones) that have no current cached health; others
   * are not touched.
   */
  async ensureHealth(ids: string[] = this.defaultProbeIds()): Promise<void> {
    const missing = ids.filter((id) => this.configs.has(id) && !this.cachedHealth(id));
    await Promise.all(missing.map((id) => this.probe(id)));
  }

  /**
   * Probes the given agents (default: all but unwanted on-demand ones) again and publishes `agent.health_changed` for any change. `check` is an
   * explicit check by the user (agents.check): it may start a missing install (the Claude Code download) in the
   * background, which a plain probe never does.
   */
  async refreshHealth(ids: string[] = this.defaultProbeIds(), mode: Exclude<PrepareMode, 'launch'> = 'probe'): Promise<void> {
    await Promise.all(ids.filter((id) => this.configs.has(id)).map((id) => this.probe(id, mode)));
  }

  /**
   * Records that a session of the agent could not be started (spec section 13: not installed, spawn
   * failed): it is cached as not ready, so selection skips it, and `agent.health_changed` is published
   * when that is news. The next `refreshHealth` (or config change) replaces it with a real probe.
   */
  markUnavailable(id: string, detail: string): void {
    const config = this.configs.get(id);
    if (!config) return;
    const previous = this.cachedHealth(id);
    // Unknown -> not ready is news too, unlike a first probe (whose result clients read from agents.list).
    this.store(
      id,
      {
        ready: false,
        installed: previous?.installed ?? false,
        authenticated: previous?.authenticated ?? 'unknown',
        detail,
        ...hintWithNote(config.hint, droppedRolesNote(config)),
      },
      true,
    );
  }

  /**
   * Makes the cached health of the given agents (default: all) unknown until they are probed again, so
   * that nothing is decided on it meanwhile; the old value is kept only to detect a change.
   */
  expireHealth(ids: string[] = this.ids()): void {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) entry.stale = true;
    }
  }

  /** Reserves a slot for a run of `id`; false when the agent is at its `maxConcurrent` (nothing reserved). */
  acquire(id: string): boolean {
    const config = this.configs.get(id);
    if (!config || this.activeRuns(id) >= config.maxConcurrent) return false;
    this.active.set(id, this.activeRuns(id) + 1);
    return true;
  }

  /** Gives back a slot taken by `acquire`. Whoever acquired it releases it when the run is over. */
  release(id: string): void {
    const count = this.activeRuns(id);
    if (count === 0) {
      this.logger?.warn('agent registry: release without an acquired slot', { agentId: id });
      return;
    }
    if (count === 1) this.active.delete(id);
    else this.active.set(id, count - 1);
  }

  activeRuns(id: string): number {
    return this.active.get(id) ?? 0;
  }

  models(agentId: string): string[] | undefined {
    return this.cachedHealth(agentId)?.models;
  }

  setCooldownView(fn: (agentId: string, model: string) => number | undefined): void {
    this.cooldownView = fn;
  }

  /** For `agents.list`: probes agents never probed, then reports the cached health. */
  async listAgents(): Promise<AgentInfo[]> {
    await this.ensureHealth();
    return [...this.configs.values()].map((config) => {
      const health = this.cachedHealth(config.id) ?? UNKNOWN_HEALTH;
      const info: AgentInfo = { id: config.id, transport: config.transport, roles: config.roles, health };
      const adapter = this.adapterMap.get(config.id);
      if (adapter) info.capabilities = adapter.capabilities;
      if (health.version) info.version = health.version;
      if (health.models && health.models.length > 0) {
        info.models = health.models.map((modelId) => {
          const tier = tierOf(config, modelId);
          const cooldownUntil = this.cooldownView?.(config.id, modelId);
          return {
            id: modelId,
            ...(tier ? { tier } : {}),
            provider: providerOf(config.id, modelId, config),
            ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
          };
        });
      }
      return info;
    });
  }

  /**
   * Spawns the agent, sends `initialize`, kills it. Never calls `authenticate`, so login problems only
   * show up when a session is opened (`authenticated` stays `'unknown'`). Does not touch the cache; use
   * `refreshHealth` for that.
   */
  async healthCheck(id: string, mode: Exclude<PrepareMode, 'launch'> = 'probe'): Promise<HealthStatus> {
    const config = this.configs.get(id);
    if (!config) {
      return {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: `unknown agent: ${id}`,
        hint: 'Add the agent to the Orchestra config.',
      };
    }
    if (config.untrusted) {
      return {
        ready: false,
        installed: true,
        authenticated: 'unknown',
        detail: `agent '${id}' configured by repository is untrusted`,
        hint: 'run `orchestra trust`',
      };
    }
    const status = await this.probeStatus(config, mode);
    const note = droppedRolesNote(config);
    return note ? { ...status, ...hintWithNote(status.hint, note) } : status;
  }

  private async probeStatus(config: AgentConfig, mode: Exclude<PrepareMode, 'launch'>): Promise<HealthStatus> {
    if (this.probeOverride) return this.probeOverride(config);
    // A dedicated adapter so the short startup bound does not apply to real sessions.
    const probe = this.adapterFor(config, this.healthTimeoutMs);
    if (probe instanceof HeadlessAdapter) return probe.healthCheck();
    const status = await probe.healthCheck(mode);
    if (!status.ready && status.installed && config.hint) return { ...status, hint: status.hint ?? config.hint };
    return status;
  }

  private install(config: AgentConfig): void {
    this.configs.set(config.id, config);
    this.adapterMap.set(config.id, this.adapterFor(config));
  }

  private bump(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
  }

  /**
   * One probe per agent at a time; the result is cached only if the agent's config did not change meanwhile. An
   * explicit check does not share a plain probe already running (that one would not start an install).
   */
  private probe(id: string, mode: Exclude<PrepareMode, 'launch'> = 'probe'): Promise<HealthStatus> {
    const running = this.probing.get(id);
    if (running && mode === 'probe') return running;
    const generation = this.generations.get(id) ?? 0;
    const run = this.healthCheck(id, mode)
      .then((health) => {
        if ((this.generations.get(id) ?? 0) === generation && this.configs.has(id)) this.store(id, health);
        return health;
      })
      .finally(() => {
        if (this.probing.get(id) === run) this.probing.delete(id);
      });
    this.probing.set(id, run);
    return run;
  }

  /** Caches the probe and publishes `agent.health_changed` when it differs from what was known before. */
  private store(id: string, health: HealthStatus, announceFirst = false): void {
    const previous = this.entries.get(id)?.health;
    this.entries.set(id, { health, stale: false });
    if (previous ? sameHealth(previous, health) : !announceFirst) return;
    this.publisher?.transact((append) => {
      append({
        taskId: null,
        type: 'agent.health_changed',
        ts: this.clock.now(),
        payload: { agentId: id, health },
      });
    });
  }

  /**
   * A background install of the agent (the Claude Code download) as it goes: progress and failure are published as
   * `agent.health_changed` (still selectable: a launch retries), and once done the agent is probed for real.
   */
  private onInstallStatus(id: string, status: InstallStatus): void {
    const config = this.configs.get(id);
    if (!config) return;
    if (status.state === 'done') {
      void this.refreshHealth([id]).catch((error: unknown) =>
        this.logger?.warn('agent registry: health refresh after install failed', {
          agentId: id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    const hint = status.state === 'failed' ? (status.hint ?? config.hint) : config.hint;
    this.store(
      id,
      {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: status.detail,
        ...(hint ? { hint } : {}),
        installOnLaunch: true,
      },
      true,
    );
  }

  private adapterFor(config: AgentConfig, startupTimeoutMs?: number): AcpAdapter | HeadlessAdapter {
    if (config.transport === 'headless') {
      return new HeadlessAdapter({
        id: config.id,
        command: config.command,
        args: config.args,
        env: config.env,
        output: config.output ?? 'stream-json',
        answerPath: config.answerPath,
        healthArgs: config.healthArgs,
        idleTimeoutMs: config.idleTimeoutSec === undefined ? undefined : config.idleTimeoutSec * 1000,
        hardTimeoutMs: config.hardTimeoutSec === undefined ? undefined : config.hardTimeoutSec * 1000,
        healthTimeoutMs: startupTimeoutMs,
      });
    }
    const prepare = config.prepareEnv;
    const info = this.logger?.info?.bind(this.logger);
    const log = info ? (message: string) => info(message, { agentId: config.id }) : undefined;
    const onInstallStatus = (status: InstallStatus) => this.onInstallStatus(config.id, status);
    return new AcpAdapter({
      prepareEnv: prepare ? (mode) => prepare(config.env ?? {}, { mode, log, onInstallStatus }) : undefined,
      id: config.id,
      command: config.command,
      args: config.args,
      env: config.env,
      sessionModes: config.sessionModes,
      startupTimeoutMs,
      hint: config.hint,
    });
  }
}

function assertUniqueIds(configs: AgentConfig[]): void {
  const seen = new Set<string>();
  for (const config of configs) {
    if (seen.has(config.id)) throw new Error(`duplicate agent id: ${config.id}`);
    seen.add(config.id);
  }
}
