import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import type { NewEvent } from '../store/index.ts';
import { recordingHooks } from '../../test/helpers/mock-adapter.ts';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { AGY_HINT } from './agy-executable.ts';
import { HeadlessAdapter } from './headless/index.ts';
import { AgentRegistry, builtinAgents, resolveBundledBin } from './registry.ts';
import type { AgentConfig } from './registry.ts';
import type { HealthStatus } from '@orchestra/protocol';
import type { InstallStatus, PrepareMode } from './types.ts';

vi.setConfig({ testTimeout: 30_000 });

const mock = (patch: Partial<AgentConfig> = {}): AgentConfig => ({
  id: 'mock',
  transport: 'acp',
  command: process.execPath,
  args: [MOCK_AGENT_MAIN],
  env: { ORCHESTRA_MOCK_SCENARIO: scenarioPath('implement-ok') },
  roles: ['implementer'],
  maxConcurrent: 1,
  ...patch,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('AgentRegistry.healthCheck', () => {
  it('reports a working agent as ready and authenticated', async () => {
    const health = await new AgentRegistry([mock()]).healthCheck('mock');
    expect(health).toMatchObject({ ready: true, installed: true, authenticated: true });
  });

  it('reports a missing command as not installed, with a hint', async () => {
    const registry = new AgentRegistry([mock({ command: 'orchestra-no-such-agent-binary', args: [] })]);
    const health = await registry.healthCheck('mock');
    expect(health).toMatchObject({ ready: false, installed: false });
    expect(health.hint).toBeTruthy();
    expect(health.detail).toContain('orchestra-no-such-agent-binary');
  });

  it('reports an installed agent that fails initialize as not ready, with the agent hint', async () => {
    const registry = new AgentRegistry([
      mock({ id: 'broken', args: ['-e', 'process.exit(3)'], hint: 'Sign in first' }),
    ]);
    const health = await registry.healthCheck('broken');
    expect(health).toMatchObject({ ready: false, installed: true, hint: 'Sign in first' });
  });

  it('gives up on an agent that never answers initialize', async () => {
    const registry = new AgentRegistry([mock({ args: ['-e', 'setInterval(() => {}, 1000)'] })], {
      healthTimeoutMs: 400,
    });
    const started = Date.now();
    const health = await registry.healthCheck('mock');
    expect(health).toMatchObject({ ready: false, installed: true });
    expect(health.detail).toContain('startup_timeout');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('reports an unknown id as not installed', async () => {
    expect(await new AgentRegistry([]).healthCheck('nope')).toMatchObject({ ready: false, installed: false });
  });

  it('reports an untrusted agent as not ready with orchestra trust hint', async () => {
    const registry = new AgentRegistry([mock({ id: 'untrusted-agent', untrusted: true })]);
    const health = await registry.healthCheck('untrusted-agent');
    expect(health).toMatchObject({
      ready: false,
      installed: true,
      authenticated: 'unknown',
      hint: 'run `orchestra trust`',
    });
  });

  it('rejects duplicate ids', () => {
    expect(() => new AgentRegistry([mock(), mock()])).toThrow(/duplicate/);
  });
});

describe('builtin agents', () => {
  it('defines claude and codex with their hints and roles', () => {
    const [claude, codex] = builtinAgents();
    expect(claude).toMatchObject({ id: 'claude', roles: ['planner', 'implementer', 'reviewer'] });
    expect(claude?.hint).toBe('Sign in to Claude Code (run `claude` once and log in)');
    expect(codex).toMatchObject({
      id: 'codex',
      roles: ['implementer', 'reviewer'],
      sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
    });
    expect(codex?.hint).toBe('Install Codex CLI and run `codex login`');
  });

  it("resolves the adapters' bins from core's node_modules/.bin", () => {
    // agy is not a bundled adapter: it is the user's Antigravity CLI.
    for (const agent of builtinAgents().filter((a) => a.id !== 'agy')) {
      expect(path.isAbsolute(agent.command)).toBe(true);
      expect(agent.command.replaceAll(path.sep, '/')).toContain('/node_modules/.bin/');
    }
  });

  it('agy sessionModes map ask and allow_listed to default', () => {
    const agy = builtinAgents().find((a) => a.id === 'agy');
    expect(agy).toMatchObject({
      id: 'agy',
      transport: 'acp',
      roles: ['implementer', 'reviewer'],
      maxConcurrent: 2,
      sessionModes: { read_only: 'default', ask: 'default', allow_listed: 'default' },
      hint: AGY_HINT,
    });
  });

  it('agy is never launched with auto or --dangerously-skip-permissions', () => {
    const agy = builtinAgents().find((a) => a.id === 'agy');
    expect(agy?.args).toEqual(['acp']);
    expect(agy?.args).not.toContain('--dangerously-skip-permissions');
    expect(Object.values(agy?.sessionModes ?? {})).not.toContain('auto');
    expect(Object.values(DEFAULT_CONFIG.agents?.agy?.sessionModes ?? {})).not.toContain('auto');
    expect(DEFAULT_CONFIG.agents?.agy?.args).toBeUndefined();
  });

  it('runs claude through the core binary itself inside a SEA', () => {
    const pkg = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-bin-')));
    dirs.push(pkg);
    const exe = path.join(pkg, 'orchestra-core.exe');
    const [claude, codex] = builtinAgents(pkg, { isSea: () => true, execPath: exe });
    expect(claude).toMatchObject({ command: exe, args: ['adapter', 'claude-agent-acp'] });
    expect(typeof claude?.prepareEnv).toBe('function');
    // Codex is not embedded: node_modules/.bin, then PATH.
    expect(codex?.command).toBe('codex-acp');
    expect(codex?.args).toBeUndefined();
  });

  it('keeps the node_modules/.bin adapter outside a SEA', () => {
    const [claude] = builtinAgents(undefined, { isSea: () => false, execPath: 'never-used' });
    expect(claude?.command.replaceAll(path.sep, '/')).toContain('/node_modules/.bin/claude-agent-acp');
    expect(claude?.args).toBeUndefined();
    expect(typeof claude?.prepareEnv).toBe('function');
  });

  it('passes the prepared env to the agent process', async () => {
    const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-env-')));
    dirs.push(tmp);
    const out = path.join(tmp, 'env.txt');
    const seen: Record<string, string>[] = [];
    const registry = new AgentRegistry([
      mock({
        id: 'envy',
        args: [
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(out)}, process.env.CLAUDE_CODE_EXECUTABLE ?? ''); process.exit(1)`,
        ],
        env: { FROM_CONFIG: '1' },
        prepareEnv: async (agentEnv) => {
          seen.push(agentEnv);
          // (mode, log and the install callback come in the second argument)
          return { env: { CLAUDE_CODE_EXECUTABLE: '/resolved/claude' } };
        },
      }),
    ]);
    const health = await registry.healthCheck('envy');
    expect(health.ready).toBe(false);
    expect(seen).toEqual([{ FROM_CONFIG: '1' }]);
    expect(readFileSync(out, 'utf8')).toBe('/resolved/claude');
  });

  it('reports a prepare problem as not ready with its hint, without launching', async () => {
    const registry = new AgentRegistry([
      mock({
        id: 'claude',
        // A launch would fail differently: the command does not exist.
        command: 'orchestra-no-such-agent',
        hint: 'Sign in',
        prepareEnv: async () => ({
          problem: { detail: 'download failed: offline', hint: 'Install Claude Code' },
        }),
      }),
    ]);
    const health = await registry.healthCheck('claude');
    expect(health).toMatchObject({
      ready: false,
      installed: false,
      detail: 'download failed: offline',
      hint: 'Install Claude Code',
    });
  });

  describe('deferred install: the one-time Claude Code download (P2.18)', () => {
    const deferredAgent = (modes: PrepareMode[], ctxOut?: { onStatus?: (s: InstallStatus) => void }) =>
      mock({
        id: 'claude',
        command: 'orchestra-no-such-agent',
        hint: 'Sign in',
        prepareEnv: async (_env, ctx) => {
          modes.push(ctx.mode);
          if (ctxOut) ctxOut.onStatus = ctx.onInstallStatus;
          return { problem: { detail: 'Claude Code will be downloaded on first use (~100 MB)', hint: 'get it', deferred: true } };
        },
      });
    const fakePublisher = (events: NewEvent[]) => ({
      transact: <T>(fn: (append: (e: NewEvent) => CoreEvent) => T): T =>
        fn((e) => {
          events.push(e);
          return { ...e, seq: events.length } as CoreEvent;
        }),
    });

    it('health probes (agents.list, ensureHealth) never ask for the download, yet the agent stays selectable', async () => {
      const modes: PrepareMode[] = [];
      const registry = new AgentRegistry([deferredAgent(modes)]);
      await registry.ensureHealth();
      const [info] = await registry.listAgents();
      expect(modes).toEqual(['probe']);
      expect(info?.health).toMatchObject({
        ready: false,
        installed: false,
        detail: 'Claude Code will be downloaded on first use (~100 MB)',
        hint: 'get it',
        installOnLaunch: true,
      });
      // A run must be able to pick it: its launch is what downloads.
      expect(registry.isHealthy('claude')).toBe(true);
    });

    it('an explicit check (agents.check) asks for it in check mode', async () => {
      const modes: PrepareMode[] = [];
      const registry = new AgentRegistry([deferredAgent(modes)]);
      await registry.refreshHealth(['claude'], 'check');
      expect(modes).toEqual(['check']);
    });

    it('startSession asks for it in launch mode', async () => {
      const modes: PrepareMode[] = [];
      const registry = new AgentRegistry([deferredAgent(modes)]);
      const cwd = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-launch-')));
      dirs.push(cwd);
      await expect(
        registry.adapters().get('claude')!.startSession({ cwd, mode: 'read_only' }, recordingHooks()),
      ).rejects.toThrow();
      expect(modes).toEqual(['launch']);
    });

    it('publishes download progress as agent.health_changed, and probes again when it is done', async () => {
      const modes: PrepareMode[] = [];
      const ctx: { onStatus?: (s: InstallStatus) => void } = {};
      const events: NewEvent[] = [];
      const registry = new AgentRegistry([deferredAgent(modes, ctx)], { publisher: fakePublisher(events) });
      await registry.refreshHealth(['claude'], 'check');
      ctx.onStatus?.({ state: 'progress', detail: 'Downloading Claude Code… 5%' });
      ctx.onStatus?.({ state: 'progress', detail: 'Downloading Claude Code… 10%' });
      const details = events
        .filter((e) => e.type === 'agent.health_changed')
        .map((e) => (e.payload as { health: { detail?: string; installOnLaunch?: boolean } }).health);
      expect(details.map((h) => h.detail)).toEqual(['Downloading Claude Code… 5%', 'Downloading Claude Code… 10%']);
      expect(details.every((h) => h.installOnLaunch === true)).toBe(true);
      expect(registry.cachedHealth('claude')?.detail).toBe('Downloading Claude Code… 10%');

      ctx.onStatus?.({ state: 'done' });
      await vi.waitFor(() => expect(modes).toEqual(['check', 'probe']));

      ctx.onStatus?.({ state: 'failed', detail: 'Claude Code download failed: offline', hint: 'get it' });
      expect(registry.cachedHealth('claude')).toMatchObject({ detail: 'Claude Code download failed: offline', installOnLaunch: true });
    });
  });

  it('prefers the package bin over PATH and falls back to the bare name', () => {
    const pkg = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-bin-')));
    dirs.push(pkg);
    expect(resolveBundledBin('fake-acp', pkg)).toBe('fake-acp');
    const bin = path.join(pkg, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const file = path.join(bin, process.platform === 'win32' ? 'fake-acp.cmd' : 'fake-acp');
    writeFileSync(file, '', { mode: 0o755 });
    expect(resolveBundledBin('fake-acp', pkg).toLowerCase()).toBe(file.toLowerCase());
  });

  it('models() returns the probed list; undefined before probing', async () => {
    const registry = new AgentRegistry([mock()]);
    expect(registry.models('mock')).toBeUndefined();
    await registry.ensureHealth(['mock']);
    expect(registry.models('mock')).toBeUndefined();

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-models-'));
    dirs.push(tmp);
    const scnPath = path.join(tmp, 'scn.json');
    writeFileSync(
      scnPath,
      JSON.stringify({
        models: ['cx/gpt-6-luna', 'ds/deepseek-v4-flash'],
        prompts: [[{ say: 'ok' }]],
      }),
    );
    const registryWithModels = new AgentRegistry([
      mock({
        env: { ORCHESTRA_MOCK_SCENARIO: scnPath },
      }),
    ]);
    expect(registryWithModels.models('mock')).toBeUndefined();
    await registryWithModels.ensureHealth(['mock']);
    expect(registryWithModels.models('mock')).toEqual(['cx/gpt-6-luna', 'ds/deepseek-v4-flash']);
  });
});

describe('on-demand probes (P4.7)', () => {
  const ready: HealthStatus = { ready: true, installed: true, authenticated: true };
  const setup = (wanted?: (id: string) => boolean) => {
    const probed: string[] = [];
    const registry = new AgentRegistry([mock({ id: 'claude' }), mock({ id: 'agy' })], {
      probe: async (config) => {
        probed.push(config.id);
        return ready;
      },
      ...(wanted ? { wanted } : {}),
    });
    return { registry, probed };
  };

  it('default probes skip agy when it is not wanted', async () => {
    const { registry, probed } = setup(() => false);
    await registry.ensureHealth();
    await registry.refreshHealth();
    expect(probed.filter((id) => id === 'agy')).toHaveLength(0);
    expect(probed.filter((id) => id === 'claude')).toHaveLength(2);
    const infos = await registry.listAgents();
    expect(infos.find((a) => a.id === 'agy')?.health).toMatchObject({
      ready: false,
      authenticated: 'unknown',
      detail: 'health not checked yet',
    });
    expect(probed).not.toContain('agy');
    expect(registry.healthState('agy')).toBe('unknown');
  });

  it('skips agy when no wanted function is given', async () => {
    const { registry, probed } = setup();
    await registry.ensureHealth();
    expect(probed).toEqual(['claude']);
  });

  it('probes agy when wanted', async () => {
    const { registry, probed } = setup((id) => id === 'agy');
    await registry.ensureHealth();
    expect(probed.sort()).toEqual(['agy', 'claude']);
    expect(registry.isHealthy('agy')).toBe(true);
  });

  it('needsProbe ignores an unwanted agy but not a wanted one (P5.7)', async () => {
    const unwanted = setup(() => false);
    expect(unwanted.registry.needsProbe()).toBe(true); // claude never probed
    await unwanted.registry.ensureHealth();
    expect(unwanted.registry.healthState('agy')).toBe('unknown');
    expect(unwanted.registry.needsProbe()).toBe(false);
    const noWanted = setup();
    await noWanted.registry.ensureHealth();
    expect(noWanted.registry.needsProbe()).toBe(false);
    const wanted = setup((id) => id === 'agy');
    await wanted.registry.ensureHealth(['claude']);
    expect(wanted.registry.needsProbe()).toBe(true);
    await wanted.registry.ensureHealth();
    expect(wanted.registry.needsProbe()).toBe(false);
  });

  it('agents.check probes agy anyway', async () => {
    const { registry, probed } = setup(() => false);
    await registry.refreshHealth(['agy'], 'check');
    expect(probed).toEqual(['agy']);
    await registry.ensureHealth(['agy']);
    expect(registry.isHealthy('agy')).toBe(true);
  });
});

describe('headless agent (P5.4)', () => {
  const testCli = fileURLToPath(new URL('./headless/test-cli.mjs', import.meta.url));
  const headless = (patch: Partial<AgentConfig> = {}): AgentConfig => ({
    id: 'h',
    transport: 'headless',
    command: process.execPath,
    args: [testCli, '--version'],
    env: { HEADLESS_TEST_MODE: 'version' },
    output: 'text',
    healthArgs: [testCli, '--version'],
    roles: ['reviewer'],
    maxConcurrent: 1,
    ...patch,
  });

  it('is ready after a health run of the CLI, and has a HeadlessAdapter', async () => {
    const registry = new AgentRegistry([headless()]);
    const [info] = await registry.listAgents();
    expect(info).toMatchObject({
      id: 'h',
      transport: 'headless',
      roles: ['reviewer'],
      health: { ready: true, installed: true, authenticated: 'unknown', version: 'test-cli 1.2.3' },
    });
    expect(info?.capabilities).toMatchObject({ loadSession: false });
    expect(registry.adapters().get('h')).toBeInstanceOf(HeadlessAdapter);
    expect(registry.isHealthy('h')).toBe(true);
  });

  it('is not ready when the health run fails, with the last stderr line', async () => {
    const registry = new AgentRegistry([headless({ env: { HEADLESS_TEST_MODE: 'version-fail' }, healthArgs: [testCli] })]);
    const health = await registry.healthCheck('h');
    expect(health).toMatchObject({ ready: false, installed: true, detail: 'bad' });
  });

  it('is not installed when the command is missing', async () => {
    const registry = new AgentRegistry([headless({ command: 'orchestra-no-such-cli', healthArgs: undefined })]);
    const health = await registry.healthCheck('h');
    expect(health).toMatchObject({ ready: false, installed: false });
    expect(health.hint).toContain('Install the CLI');
  });

  it('without healthArgs only checks that the command resolves', async () => {
    const registry = new AgentRegistry([headless({ healthArgs: undefined, env: { HEADLESS_TEST_MODE: 'version-fail' } })]);
    expect(await registry.healthCheck('h')).toMatchObject({ ready: true, installed: true });
  });

  it('names the dropped roles in the hint, wherever the health is reported', async () => {
    const dropped = headless({ droppedRoles: ['planner', 'implementer'] });
    const registry = new AgentRegistry([dropped]);
    const note = 'headless agents only review; ignored roles: planner, implementer';
    expect((await registry.healthCheck('h')).hint).toBe(note);
    const [info] = await registry.listAgents();
    expect(info?.health.hint).toBe(note);

    const failing = new AgentRegistry([{ ...dropped, env: { HEADLESS_TEST_MODE: 'version-fail' }, healthArgs: [testCli] }]);
    expect((await failing.healthCheck('h')).hint).toBe(note);
    const missing = new AgentRegistry([{ ...dropped, command: 'orchestra-no-such-cli', healthArgs: undefined }]);
    expect((await missing.healthCheck('h')).hint).toBe(`Install the CLI or fix agents.h.command; ${note}`);
  });

  it('adds no note without dropped roles', async () => {
    expect((await new AgentRegistry([headless()]).healthCheck('h')).hint).toBeUndefined();
  });

  it('is not ready when untrusted, with the trust hint, and does not run the CLI', async () => {
    const registry = new AgentRegistry([headless({ untrusted: true, command: 'orchestra-no-such-cli' })]);
    expect(await registry.healthCheck('h')).toMatchObject({
      ready: false,
      installed: true,
      hint: 'run `orchestra trust`',
    });
  });

  it('lets the probe override win', async () => {
    const answer: HealthStatus = { ready: true, installed: true, authenticated: 'unknown', detail: 'override' };
    const registry = new AgentRegistry([headless({ command: 'orchestra-no-such-cli' })], { probe: async () => answer });
    expect(await registry.healthCheck('h')).toEqual(answer);
  });

  it('gives up on a health run that hangs', async () => {
    const registry = new AgentRegistry([headless({ env: { HEADLESS_TEST_MODE: 'hang' }, healthArgs: [testCli, '--hang'] })], {
      healthTimeoutMs: 400,
    });
    const health = await registry.healthCheck('h');
    expect(health).toMatchObject({ ready: false, installed: true });
    expect(health.detail).toContain('timed out');
  });
});
