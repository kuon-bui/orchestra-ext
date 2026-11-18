import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRegistry, builtinAgents, resolveBundledBin } from './registry.ts';
import type { AgentConfig } from './registry.ts';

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
    for (const agent of builtinAgents()) {
      expect(path.isAbsolute(agent.command)).toBe(true);
      expect(agent.command.replaceAll(path.sep, '/')).toContain('/node_modules/.bin/');
    }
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
