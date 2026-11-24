import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreEvent, HealthStatus } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { ConfigService } from '../config/watch.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createConfiguredRegistry } from './from-config.ts';
import { buildRegistryAgentConfigs } from '../config/load.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { AGY_HINT } from './agy-executable.ts';
import { AgentRegistry, builtinAgents } from './registry.ts';
import type { AgentConfig } from './registry.ts';

const cfg = (id: string, patch: Partial<AgentConfig> = {}): AgentConfig => ({
  id,
  transport: 'acp',
  command: 'never-spawned',
  roles: ['implementer'],
  maxConcurrent: 2,
  ...patch,
});

const ok: HealthStatus = { ready: true, installed: true, authenticated: 'unknown' };
const down: HealthStatus = { ready: false, installed: false, authenticated: 'unknown', detail: 'gone' };

let fx: StoreFixture;
let emitted: CoreEvent[];
beforeEach(() => {
  fx = createStoreFixture();
  emitted = [];
});
afterEach(() => fx.cleanup());

/** A registry whose probe answers from `answers` (mutable) and counts probes per agent. */
function probed(agents: AgentConfig[], publish = true) {
  const answers = new Map<string, HealthStatus>();
  const calls: string[] = [];
  const bus = createEventBus();
  bus.on('*', (e) => emitted.push(e));
  const registry = new AgentRegistry(agents, {
    publisher: publish ? createEventPublisher(fx.store, bus) : undefined,
    probe: async (c) => {
      calls.push(c.id);
      return answers.get(c.id) ?? ok;
    },
  });
  return { registry, answers, calls };
}

describe('health cache', () => {
  it('probes an agent once, then serves the cache; refreshHealth probes again', async () => {
    const { registry, calls } = probed([cfg('a')]);
    expect(registry.isHealthy('a')).toBe(false);
    await registry.ensureHealth();
    await registry.ensureHealth();
    expect(calls).toEqual(['a']);
    expect(registry.isHealthy('a')).toBe(true);
    await registry.refreshHealth(['a']);
    expect(calls).toEqual(['a', 'a']);
  });

  it('shares one in-flight probe between concurrent callers', async () => {
    const { registry, calls } = probed([cfg('a')]);
    await Promise.all([registry.ensureHealth(), registry.ensureHealth(['a']), registry.refreshHealth(['a'])]);
    expect(calls).toEqual(['a']);
  });

  it('never treats an untrusted agent as healthy and does not probe the adapter for it', async () => {
    const { registry, calls } = probed([cfg('a', { untrusted: true })]);
    await registry.ensureHealth();
    expect(registry.cachedHealth('a')).toMatchObject({ ready: false, hint: 'run `orchestra trust`' });
    expect(registry.isHealthy('a')).toBe(false);
    expect(calls).toEqual([]);
  });

  it('gives a headless agent an adapter and reports it by what its command does', async () => {
    const registry = new AgentRegistry([cfg('h', { transport: 'headless', output: 'text', roles: ['reviewer'] })]);
    const [info] = await registry.listAgents();
    expect(info).toMatchObject({ id: 'h', transport: 'headless', health: { ready: false, installed: false } });
    expect(info?.health.detail).not.toContain('P3');
    expect(info?.capabilities).toMatchObject({ loadSession: false });
    expect(registry.adapters().has('h')).toBe(true);
    expect(registry.isHealthy('h')).toBe(false);
  });
});

describe('agent.health_changed', () => {
  const stored = () => fx.store.events.since(0).filter((e) => e.type === 'agent.health_changed');

  it('is global, durable and carries the agent id and new health, only when readiness changes', async () => {
    const { registry, answers } = probed([cfg('a')]);
    await registry.refreshHealth(); // first probe: nothing to compare with
    expect(emitted).toEqual([]);

    await registry.refreshHealth(); // unchanged
    expect(emitted).toEqual([]);

    answers.set('a', down);
    await registry.refreshHealth();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      taskId: null,
      type: 'agent.health_changed',
      payload: { agentId: 'a', health: down },
    });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]?.taskId).toBeNull();

    await registry.refreshHealth(); // still down
    expect(emitted).toHaveLength(1);

    answers.set('a', ok);
    await registry.refreshHealth();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.payload).toMatchObject({ agentId: 'a', health: ok });
  });

  it('is also emitted when the explaining detail or hint changes while not ready', async () => {
    const { registry, answers } = probed([cfg('a')]);
    answers.set('a', down);
    await registry.refreshHealth();
    answers.set('a', { ...down, detail: 'login expired', hint: 'log in' });
    await registry.refreshHealth();
    expect(emitted).toHaveLength(1);
  });

  it('is emitted when a changed agent turns out different from before the change', async () => {
    const { registry, answers } = probed([cfg('a')]);
    await registry.refreshHealth();
    answers.set('a', down);
    registry.update([cfg('a', { command: 'other' })]);
    await registry.ensureHealth();
    expect(emitted).toHaveLength(1);
  });

  it('markUnavailable caches the agent as not ready and publishes the change until a probe says otherwise', async () => {
    const { registry, calls } = probed([cfg('a', { hint: 'install a' })]);
    await registry.ensureHealth();
    registry.markUnavailable('a', 'command_not_found');
    expect(registry.healthState('a')).toBe('unhealthy');
    expect(registry.cachedHealth('a')).toMatchObject({
      ready: false,
      detail: 'command_not_found',
      hint: 'install a',
    });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]?.payload).toMatchObject({ agentId: 'a', health: { ready: false } });

    registry.markUnavailable('a', 'command_not_found'); // no news
    await registry.ensureHealth(); // served from the cache, no probe
    expect(stored()).toHaveLength(1);
    expect(calls).toEqual(['a']);

    await registry.refreshHealth(['a']);
    expect(registry.isHealthy('a')).toBe(true);
    expect(stored()).toHaveLength(2);
    registry.markUnavailable('ghost', 'x'); // unknown agents are ignored
  });

  it('markUnavailable publishes even when the agent was never probed', () => {
    const { registry } = probed([cfg('a')]);
    registry.markUnavailable('a', 'spawn_failed');
    expect(registry.healthState('a')).toBe('unhealthy');
    expect(stored()).toHaveLength(1);
    expect(stored()[0]?.payload).toMatchObject({
      agentId: 'a',
      health: { ready: false, detail: 'spawn_failed' },
    });
  });

  it('expireHealth makes cached health unknown until the next probe, which publishes a change', async () => {
    const { registry, calls } = probed([cfg('a'), cfg('b')]);
    await registry.ensureHealth();
    registry.markUnavailable('a', 'command_not_found');
    registry.expireHealth();
    expect(registry.healthState('a')).toBe('unknown');
    expect(registry.healthState('b')).toBe('unknown');
    await registry.ensureHealth();
    expect(calls.sort()).toEqual(['a', 'a', 'b', 'b']);
    expect(registry.isHealthy('a')).toBe(true);
    // not ready (marked) -> ready (probed): two changes; b did not change.
    expect(stored().map((e) => (e.payload as { health: { ready: boolean } }).health.ready)).toEqual([
      false,
      true,
    ]);
  });

  it('works without a publisher', async () => {
    const { registry, answers } = probed([cfg('a')], false);
    await registry.refreshHealth();
    answers.set('a', down);
    await registry.refreshHealth();
    expect(registry.isHealthy('a')).toBe(false);
  });
});

describe('update (config reload)', () => {
  it('adds and removes agents and keeps the live adapter map in sync', async () => {
    const { registry } = probed([cfg('a'), cfg('b')]);
    const adapters = registry.adapters();
    const adapterA = adapters.get('a');
    registry.update([cfg('a'), cfg('c')]);
    expect(registry.ids()).toEqual(['a', 'c']);
    expect([...adapters.keys()]).toEqual(['a', 'c']);
    expect(adapters.get('a')).toBe(adapterA);
    expect(registry.config('b')).toBeUndefined();
  });

  it('keeps cache and adapter when only roles or capacity change', async () => {
    const { registry, calls } = probed([cfg('a')]);
    await registry.ensureHealth();
    const adapter = registry.adapters().get('a');
    registry.update([cfg('a', { roles: ['reviewer'], maxConcurrent: 5 })]);
    expect(registry.config('a')).toMatchObject({ roles: ['reviewer'], maxConcurrent: 5 });
    expect(registry.isHealthy('a')).toBe(true);
    expect(registry.adapters().get('a')).toBe(adapter);
    expect(calls).toEqual(['a']);
  });

  it('invalidates the health and replaces the adapter when the launch settings change', async () => {
    const { registry, calls } = probed([cfg('a')]);
    await registry.ensureHealth();
    const adapter = registry.adapters().get('a');
    registry.update([cfg('a', { args: ['--new'] })]);
    expect(registry.isHealthy('a')).toBe(false);
    expect(registry.cachedHealth('a')).toBeUndefined();
    expect(registry.adapters().get('a')).not.toBe(adapter);
    await registry.ensureHealth();
    expect(calls).toEqual(['a', 'a']);
    expect(registry.isHealthy('a')).toBe(true);
  });

  it('invalidates the health when an agent becomes untrusted', async () => {
    const { registry } = probed([cfg('a')]);
    await registry.ensureHealth();
    registry.update([cfg('a', { untrusted: true })]);
    expect(registry.isHealthy('a')).toBe(false);
  });

  it('invalidates the health when sessionModes change', async () => {
    const { registry, calls } = probed([cfg('a')]);
    await registry.ensureHealth();
    const adapter = registry.adapters().get('a');
    registry.update([cfg('a', { sessionModes: { read_only: 'read-only' } })]);
    expect(registry.isHealthy('a')).toBe(false);
    expect(registry.cachedHealth('a')).toBeUndefined();
    expect(registry.adapters().get('a')).not.toBe(adapter);
    await registry.ensureHealth();
    expect(calls).toEqual(['a', 'a']);
    expect(registry.isHealthy('a')).toBe(true);
  });

  it('discards a probe that was in flight for the old config', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const registry = new AgentRegistry([cfg('a')], {
      probe: async (c) => {
        if (c.command === 'never-spawned') await gate;
        return c.command === 'never-spawned' ? down : ok;
      },
    });
    const stale = registry.ensureHealth();
    registry.update([cfg('a', { command: 'fresh' })]);
    finish();
    await stale;
    expect(registry.cachedHealth('a')).toBeUndefined();
    await registry.ensureHealth();
    expect(registry.isHealthy('a')).toBe(true);
  });

  it('does not touch the counters of running sessions, even of a removed agent', () => {
    const { registry } = probed([cfg('a')]);
    registry.acquire('a');
    registry.update([cfg('a', { args: ['x'] })]);
    expect(registry.activeRuns('a')).toBe(1);
    registry.update([]);
    expect(registry.activeRuns('a')).toBe(1);
    registry.release('a');
    expect(registry.activeRuns('a')).toBe(0);
  });

  it('rejects duplicate ids without changing anything', () => {
    const { registry } = probed([cfg('a')]);
    expect(() => registry.update([cfg('b'), cfg('b')])).toThrow(/duplicate/);
    expect(registry.ids()).toEqual(['a']);
  });
});

describe('active-run counters', () => {
  it('acquire stops at maxConcurrent and release gives the slot back', () => {
    const { registry } = probed([cfg('a', { maxConcurrent: 2 })]);
    expect(registry.acquire('a')).toBe(true);
    expect(registry.acquire('a')).toBe(true);
    expect(registry.acquire('a')).toBe(false);
    expect(registry.activeRuns('a')).toBe(2);
    registry.release('a');
    expect(registry.acquire('a')).toBe(true);
    registry.release('a');
    registry.release('a');
    registry.release('a');
    expect(registry.activeRuns('a')).toBe(0);
  });

  it('warns when a slot is released that was never acquired, and keeps the count at zero', () => {
    const warnings: [string, unknown][] = [];
    const registry = new AgentRegistry([cfg('a')], {
      logger: { warn: (m, f) => void warnings.push([m, f]) },
    });
    registry.release('a');
    expect(warnings).toEqual([['agent registry: release without an acquired slot', { agentId: 'a' }]]);
    expect(registry.activeRuns('a')).toBe(0);
    registry.acquire('a');
    registry.release('a');
    expect(warnings).toHaveLength(1);
  });

  it('refuses unknown agents', () => {
    expect(probed([]).registry.acquire('nope')).toBe(false);
  });
});

describe('healthState', () => {
  it('tells unknown (never probed, or changed since) from unhealthy and healthy', async () => {
    const { registry, answers } = probed([cfg('a'), cfg('u', { untrusted: true })]);
    answers.set('a', down);
    expect(registry.healthState('a')).toBe('unknown');
    expect(registry.healthState('u')).toBe('unhealthy');
    expect(registry.healthState('nope')).toBe('unhealthy');
    await registry.ensureHealth();
    expect(registry.healthState('a')).toBe('unhealthy');
    answers.set('a', ok);
    await registry.refreshHealth(['a']);
    expect(registry.healthState('a')).toBe('healthy');
    registry.update([cfg('a', { command: 'other' })]);
    expect(registry.healthState('a')).toBe('unknown');
  });
});

describe('listAgents', () => {
  it('reports a neutral unknown health, not "unsupported", for an ACP agent whose health is stale', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const registry = new AgentRegistry([cfg('a')], {
      probe: async () => {
        await gate;
        return ok;
      },
    });
    const listing = registry.listAgents();
    registry.update([cfg('a', { command: 'changed' })]);
    finish();
    const [info] = await listing;
    expect(info?.health).toMatchObject({ ready: false, detail: 'health not checked yet' });
    expect(info?.health.detail).not.toContain('P3');
  });

  it('lists every agent with roles, transport, capabilities and probed health', async () => {
    const { registry, answers, calls } = probed([cfg('a'), cfg('b', { roles: ['reviewer'] })]);
    answers.set('b', { ...down, version: '1.2.3' });
    const list = await registry.listAgents();
    expect(list.map((i) => i.id)).toEqual(['a', 'b']);
    expect(list[0]).toMatchObject({ transport: 'acp', roles: ['implementer'], health: { ready: true } });
    expect(list[0]?.capabilities).toBeDefined();
    expect(list[1]).toMatchObject({ roles: ['reviewer'], version: '1.2.3', health: { ready: false } });
    await registry.listAgents();
    expect(calls.sort()).toEqual(['a', 'b']);
  });
});

describe('createConfiguredRegistry', () => {
  let tmp: string;
  let service: ConfigService;
  beforeEach(() => {
    tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-regcfg-')));
  });
  afterEach(() => {
    service?.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const writeHome = (agents: Record<string, unknown>) =>
    writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ agents }));

  it('builds the registry from the config and follows reloads', () => {
    service = new ConfigService({ homeDir: tmp });
    const { registry, dispose } = createConfiguredRegistry(service);
    expect(registry.ids()).toEqual(['claude', 'codex', 'agy']);
    // The pinned adapter shipped with core wins over the bare default command.
    expect(registry.config('claude')?.command.replaceAll(path.sep, '/')).toContain('/node_modules/.bin/');

    writeHome({
      mine: { transport: 'acp', command: 'my-agent', roles: ['reviewer'], maxConcurrent: 1 },
      old: { transport: 'headless', command: 'agy', roles: ['reviewer'], maxConcurrent: 1 },
      codex: { transport: 'acp', command: 'codex-acp', roles: ['implementer'], maxConcurrent: 4 },
    });
    service.reload();
    expect(registry.ids().sort()).toEqual(['agy', 'claude', 'codex', 'mine', 'old']);
    expect(registry.config('mine')).toMatchObject({ command: 'my-agent', roles: ['reviewer'] });
    expect(registry.config('old')?.transport).toBe('headless');
    expect(registry.config('codex')).toMatchObject({ maxConcurrent: 4, roles: ['implementer'] });
    expect(registry.adapters().has('old')).toBe(true);

    writeHome({});
    service.reload();
    expect(registry.ids()).toEqual(['claude', 'codex', 'agy']);

    dispose();
    writeHome({ mine: { transport: 'acp', command: 'my-agent', roles: ['reviewer'], maxConcurrent: 1 } });
    service.reload();
    expect(registry.ids()).toEqual(['claude', 'codex', 'agy']);
  });

  it('buildRegistryAgentConfigs copies model, modelTiers, and modelByKind to AgentConfig', () => {
    const configs = buildRegistryAgentConfigs({
      config: {
        version: 1,
        agents: {
          custom: {
            transport: 'acp',
            command: 'my-agent',
            roles: ['planner'],
            maxConcurrent: 1,
            model: 'ds/deepseek-v4-flash',
            modelTiers: {
              'cx/gpt-6-luna': { tier: 'quality', provider: 'openai' },
            },
            modelByKind: {
              plan: 'cx/gpt-6-luna',
            },
          },
        },
      } as never,
      errors: [],
      warnings: [],
      sources: [],
      untrustedAgents: [],
      untrustedVerify: false,
    });
    const custom = configs.find((c) => c.id === 'custom');
    expect(custom).toBeDefined();
    expect(custom?.model).toBe('ds/deepseek-v4-flash');
    expect(custom?.modelTiers).toEqual({
      'cx/gpt-6-luna': { tier: 'quality', provider: 'openai' },
    });
    expect(custom?.modelByKind).toEqual({
      plan: 'cx/gpt-6-luna',
    });
  });
});

describe('headless agents review only', () => {
  const build = (agent: Record<string, unknown>) =>
    buildRegistryAgentConfigs({
      config: { version: 1, agents: { h: { transport: 'headless', command: 'cli', ...agent } } } as never,
      errors: [],
      warnings: [],
      sources: [],
      untrustedAgents: [],
      untrustedVerify: false,
    }).find((c) => c.id === 'h');

  it('defaults to reviewer and stream-json, with nothing dropped', () => {
    const h = build({});
    expect(h).toMatchObject({ roles: ['reviewer'], output: 'stream-json' });
    expect(h).not.toHaveProperty('droppedRoles');
  });

  it('drops planner and implementer and keeps reviewer', () => {
    expect(build({ roles: ['planner', 'implementer', 'reviewer'] })).toMatchObject({
      roles: ['reviewer'],
      droppedRoles: ['planner', 'implementer'],
    });
  });

  it('leaves no role when only implementer is configured', () => {
    expect(build({ roles: ['implementer'] })).toMatchObject({ roles: [], droppedRoles: ['implementer'] });
  });

  it('keeps a configured reviewer-only list without dropped roles', () => {
    const h = build({ roles: ['reviewer'] });
    expect(h?.roles).toEqual(['reviewer']);
    expect(h).not.toHaveProperty('droppedRoles');
  });

  it('copies output, answerPath, healthArgs and the timeouts', () => {
    expect(
      build({
        output: 'json',
        answerPath: 'response',
        healthArgs: ['--version'],
        idleTimeoutSec: 120,
        hardTimeoutSec: 900,
      }),
    ).toMatchObject({
      output: 'json',
      answerPath: 'response',
      healthArgs: ['--version'],
      idleTimeoutSec: 120,
      hardTimeoutSec: 900,
    });
  });

  it('leaves ACP agents unchanged', () => {
    const acp = buildRegistryAgentConfigs({
      config: { version: 1, agents: { a: { transport: 'acp', command: 'x', output: 'json' } } } as never,
      errors: [],
      warnings: [],
      sources: [],
      untrustedAgents: [],
      untrustedVerify: false,
    }).find((c) => c.id === 'a');
    expect(acp?.roles).toEqual(['implementer']);
    expect(acp).not.toHaveProperty('output');
    expect(acp).not.toHaveProperty('droppedRoles');
  });
});

describe('built-in agy', () => {
  const loaded = (agents: Record<string, unknown>) => ({
    config: { ...DEFAULT_CONFIG, agents: { ...DEFAULT_CONFIG.agents, ...agents } } as never,
    errors: [],
    warnings: [],
    sources: [],
    untrustedAgents: [],
    untrustedVerify: false,
  });

  it('built-in agy launches <resolved> acp exactly once', () => {
    const agy = buildRegistryAgentConfigs(loaded({})).find((c) => c.id === 'agy');
    const builtin = builtinAgents().find((b) => b.id === 'agy');
    expect(agy).toMatchObject({ transport: 'acp', command: builtin?.command, args: ['acp'], hint: AGY_HINT });
    expect(agy?.sessionModes).toEqual(builtin?.sessionModes);
  });

  it('user-configured agy command keeps the user args only', () => {
    const agy = buildRegistryAgentConfigs(
      loaded({
        agy: {
          transport: 'acp',
          command: 'C:/x/agy.exe',
          args: ['--foo'],
          roles: ['reviewer'],
          maxConcurrent: 1,
        },
      }),
    ).find((c) => c.id === 'agy');
    expect(agy).toMatchObject({ command: 'C:/x/agy.exe', args: ['--foo'] });
  });

  it('a headless agy keeps its own command and args', () => {
    const agy = buildRegistryAgentConfigs(
      loaded({
        agy: {
          transport: 'headless',
          command: 'agy',
          args: ['-p', '{prompt}'],
          roles: ['reviewer'],
          maxConcurrent: 1,
        },
      }),
    ).find((c) => c.id === 'agy');
    expect(agy).toMatchObject({ transport: 'headless', command: 'agy', args: ['-p', '{prompt}'] });
  });

  it('default roles do not include agy', () => {
    const roles = DEFAULT_CONFIG.roles;
    expect(roles?.planner).not.toBe('agy');
    expect(roles?.implementers).not.toContain('agy');
    expect(roles?.reviewers).not.toContain('agy');
  });
});
