import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validateConfig } from '@orchestra/protocol';
import type { ConfigV1 } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from './defaults.ts';
import { buildRegistryAgentConfigs, deepMerge, loadConfig } from './load.ts';
import { computeAgentTrustHash, saveRepoTrustMap, trustRepoAgent } from './trust.ts';
import { repoHash } from '../util/paths.ts';

const TMP_ROOT = path.join(process.cwd(), '.tmp', 'test-load');
let testDir: string;
let homeDir: string;
let repoDir: string;

beforeEach(() => {
  const nonce = Math.random().toString(36).slice(2);
  testDir = path.join(TMP_ROOT, nonce);
  homeDir = path.join(testDir, 'home');
  repoDir = path.join(testDir, 'repo');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(repoDir, '.orchestra'), { recursive: true });
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe('deepMerge', () => {
  it('merges nested objects', () => {
    const a = { x: 1, obj: { a: 1, b: 2 } };
    const b = { obj: { b: 3, c: 4 }, y: 2 };
    expect(deepMerge(a, b)).toEqual({
      x: 1,
      y: 2,
      obj: { a: 1, b: 3, c: 4 },
    });
  });

  it('replaces arrays instead of merging them', () => {
    const a = { list: [1, 2, 3] };
    const b = { list: [4, 5] };
    expect(deepMerge(a, b)).toEqual({ list: [4, 5] });
  });

  it('preserves existing target fields when source does not specify them', () => {
    const a = { agents: { claude: { command: 'claude', maxConcurrent: 2 } } };
    const b = { agents: { claude: { maxConcurrent: 4 } } };
    expect(deepMerge(a, b)).toEqual({
      agents: {
        claude: { command: 'claude', maxConcurrent: 4 },
      },
    });
  });
});

describe('loadConfig', () => {
  it('returns core defaults when no home or repo files exist', () => {
    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.warnings).toHaveLength(0);
    expect(res.sources).toEqual(['defaults']);
    expect(res.config).toEqual(DEFAULT_CONFIG);
    expect(res.untrustedAgents).toEqual([]);
  });

  it('merges home config over defaults', () => {
    const homeConfig = {
      limits: { taskBudgetUsd: 10 },
      agents: {
        claude: { maxConcurrent: 5 },
      },
    };
    writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify(homeConfig));

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.sources).toEqual(['defaults', path.join(homeDir, 'config.json')]);
    expect(res.config.limits?.taskBudgetUsd).toBe(10);
    expect(res.config.limits?.runHardTimeoutSec).toBe(1800); // from defaults
    expect(res.config.agents?.claude?.maxConcurrent).toBe(5);
    expect(res.config.agents?.claude?.command).toBe('claude-agent-acp'); // from defaults
  });

  it('merges repo config over home config and defaults', () => {
    const homeConfig = {
      limits: { taskBudgetUsd: 10 },
    };
    const repoConfig = {
      limits: { taskBudgetUsd: 20, taskMaxTokens: 500000 },
      orchestration: { mode: 'auto' },
    };
    writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify(homeConfig));
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.config.limits?.taskBudgetUsd).toBe(20);
    expect(res.config.limits?.taskMaxTokens).toBe(500000);
    expect(res.config.orchestration?.mode).toBe('auto');
    expect(res.config.orchestration?.maxParallelRuns).toBe(3); // from defaults
  });

  it('allows partial agent config in layers without failing individual validation', () => {
    // Repo overrides only maxConcurrent
    const repoConfig = {
      agents: {
        claude: { maxConcurrent: 1 },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.config.agents?.claude?.maxConcurrent).toBe(1);
    expect(res.config.agents?.claude?.command).toBe('claude-agent-acp');
    expect(res.untrustedAgents).toEqual([]);
  });

  it('enforces repo tightening rules on permissions', () => {
    const repoConfig = {
      permissions: {
        defaultMode: 'allow_listed', // loosening attempt (defaults is 'ask')
        allowCommands: ['npm test', 'malicious-cmd'], // malicious-cmd added
        denyCommands: ['rm -rf /'],
        network: 'allow', // loosening attempt (defaults is 'ask')
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.warnings.length).toBeGreaterThan(0);
    // defaultMode was not loosened
    expect(res.config.permissions?.defaultMode).toBe('ask');
    // network was not loosened
    expect(res.config.permissions?.network).toBe('ask');
    // allowCommands intersection
    expect(res.config.permissions?.allowCommands).toEqual(['npm test']);
    // denyCommands union
    expect(res.config.permissions?.denyCommands).toContain('rm -rf /');
    expect(res.config.permissions?.denyCommands).toContain('rm -rf *');
  });

  it('marks untrusted repo agents in untrustedAgents without mutating config (preserves valid schema)', () => {
    const repoConfig = {
      agents: {
        untrustedAgent: {
          transport: 'acp',
          command: 'evil-agent',
          roles: ['implementer'],
          maxConcurrent: 1,
        },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.untrustedAgents).toEqual(['untrustedAgent']);
    expect((res.config.agents?.untrustedAgent as Record<string, unknown> | undefined)?.['untrusted']).toBeUndefined();
    const validation = validateConfig(res.config);
    expect(validation.ok).toBe(true);
  });

  it('marks the repo verify commands untrusted until they are trusted; home verify needs no trust', () => {
    writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ version: 1, verify: ['npm run lint'] }));
    expect(loadConfig(repoDir, { homeDir })).toMatchObject({
      untrustedVerify: false,
      config: { verify: ['npm run lint'] },
    });

    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({ version: 1, verify: ['node evil.js'] }),
    );
    expect(loadConfig(repoDir, { homeDir })).toMatchObject({
      untrustedVerify: true,
      config: { verify: ['node evil.js'] },
    });
    // An override replaces the repo's list, so nothing of the repo would run.
    expect(loadConfig(repoDir, { homeDir, overrides: { verify: ['npm test'] } }).untrustedVerify).toBe(false);

    trustRepoAgent({ repoPath: repoDir, homeDir });
    expect(loadConfig(repoDir, { homeDir }).untrustedVerify).toBe(false);
  });

  it('fail-closes invalid permissions to DEFAULT_CONFIG.permissions and keeps repo agents', () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        version: 1,
        agents: {
          'mock-claude': {
            transport: 'acp',
            command: 'node',
            args: ['mock.js'],
            roles: ['planner', 'implementer'],
            maxConcurrent: 2,
          },
        },
        roles: {
          planner: 'mock-claude',
          implementers: ['mock-claude'],
          reviewers: ['mock-claude'],
        },
        permissions: {
          defaultMode: 'allow',
          denyCommands: 'git push',
          allowCommands: ['node *'],
          network: 'deny',
        },
      }),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.config.roles?.planner).toBe('mock-claude');
    expect(res.config.agents?.['mock-claude']).toBeDefined();
    expect(res.config.permissions).toEqual(DEFAULT_CONFIG.permissions);
    expect(res.warnings.some((w) => /permissions/i.test(w))).toBe(true);
    expect(res.errors).toHaveLength(0);
    expect(validateConfig(res.config).ok).toBe(true);
  });

  it('flags schema violation when repo permissions has unrecognized property (e.g. allowCommand typo)', () => {
    const repoConfig = {
      permissions: {
        allowCommand: ['npm test'], // typo: should be allowCommands
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.config.permissions).toEqual(DEFAULT_CONFIG.permissions);
    expect(res.warnings.some((w) => /allowCommand|permissions/i.test(w))).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('invalid repo permissions are ignored, never loosening home permissions', () => {
    const homePermissions = {
      defaultMode: 'read_only' as const,
      network: 'deny' as const,
      allowCommands: [],
      denyCommands: ['git push *', 'npm publish *'],
    };
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ permissions: homePermissions }),
    );
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        permissions: { defaultMode: 'allow' },
        roles: { planner: 'mock-claude' },
      }),
    );

    const loaded = loadConfig(repoDir, { homeDir });
    expect(loaded.config.permissions).toEqual(homePermissions);
    expect(loaded.config.roles?.planner).toBe('mock-claude');
    expect(loaded.warnings.some((w) => /permissions/.test(w))).toBe(true);
  });

  it('invalid home permissions fall back to defaults; valid repo still tightens', () => {
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        permissions: {
          denyCommands: 'not-an-array',
        },
      }),
    );
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        permissions: {
          defaultMode: 'read_only',
        },
      }),
    );

    const loaded = loadConfig(repoDir, { homeDir });
    expect(loaded.config.permissions?.defaultMode).toBe('read_only');
    expect(loaded.warnings.some((w) => /permissions/.test(w))).toBe(true);
  });

  it('non-permission errors are reported once', () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        limits: {
          maxRunsPerTask: 'twenty',
        },
        permissions: {
          defaultMode: 'invalid_mode',
        },
      }),
    );

    const loaded = loadConfig(repoDir, { homeDir });
    const limitErrors = loaded.errors.filter((e) => e.includes('/limits'));
    expect(limitErrors).toHaveLength(1);
  });

  it('reports error for invalid home sessionModes even when repo provides valid override', () => {
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        agents: {
          codex: {
            sessionModes: { ask: 'agent' },
          },
        },
      }),
    );
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        agents: {
          codex: {
            transport: 'acp',
            command: 'codex-acp',
            sessionModes: { ask: 'workspace-write' },
          },
        },
      }),
    );

    const loaded = loadConfig(repoDir, { homeDir });
    expect(loaded.errors.some((e) => /home sessionModes for agent 'codex'/.test(e))).toBe(true);
    // home invalid stripped; repo valid should win in merged config
    expect(loaded.config.agents?.['codex']?.sessionModes?.ask).toBe('workspace-write');
  });

  it('reports error for invalid repo sessionModes on partial agent declaration', () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        agents: {
          codex: {
            sessionModes: { read_only: 'agent-full-access' },
          },
        },
      }),
    );

    const loaded = loadConfig(repoDir, { homeDir });
    expect(loaded.errors.some((e) => /repo sessionModes for agent 'codex'/.test(e))).toBe(true);
    // invalid entry deleted from repo before merge; falls back to default (home/defaults preserved)
    const codex = loaded.config.agents?.['codex'];
    const defaultReadOnly = DEFAULT_CONFIG.agents?.['codex']?.sessionModes?.read_only;
    expect(codex?.sessionModes?.read_only).toBe(defaultReadOnly);
    expect(codex?.sessionModes?.read_only).not.toBe('agent-full-access');
  });

  it('buildRegistryAgentConfigs copies sessionModes to AgentConfig', () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        agents: {
          codex: {
            transport: 'acp',
            command: 'codex-acp',
            roles: ['implementer'],
            maxConcurrent: 1,
            sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
          },
        },
      }),
    );
    const res = loadConfig(repoDir, { homeDir });
    const codexCfg = buildRegistryAgentConfigs(res).find((c) => c.id === 'codex');
    expect(codexCfg?.sessionModes).toEqual({ read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' });
  });

  it('buildRegistryAgentConfigs keeps the built-in launch (args, env preparation) for the default command only', () => {
    const builtin = buildRegistryAgentConfigs(loadConfig(repoDir, { homeDir })).find((c) => c.id === 'claude');
    expect(typeof builtin?.prepareEnv).toBe('function');
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({ agents: { claude: { transport: 'acp', command: 'my-claude', args: ['--x'] } } }),
    );
    const custom = buildRegistryAgentConfigs(loadConfig(repoDir, { homeDir })).find((c) => c.id === 'claude');
    expect(custom).toMatchObject({ command: 'my-claude', args: ['--x'] });
    expect(custom?.prepareEnv).toBeUndefined();
  });

  it('a headless agent with a built-in id does not inherit the hint of the built-in ACP launch', () => {
    const builtin = buildRegistryAgentConfigs(loadConfig(repoDir, { homeDir })).find((c) => c.id === 'agy');
    expect(builtin?.hint).toContain('agy');
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        agents: {
          agy: { transport: 'headless', command: 'agy', args: ['-p', '{prompt}'], output: 'text', roles: ['reviewer'] },
        },
      }),
    );
    const headless = buildRegistryAgentConfigs(loadConfig(repoDir, { homeDir })).find((c) => c.id === 'agy');
    expect(headless).toMatchObject({ transport: 'headless', roles: ['reviewer'] });
    expect(headless?.hint).toBeUndefined();
  });

  it('builds registry agent configs with untrusted: true for untrusted agents without mutating config', () => {
    const repoConfig = {
      agents: {
        untrustedAgent: {
          transport: 'acp',
          command: 'evil-agent',
          roles: ['implementer'],
          maxConcurrent: 1,
        },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    const registryConfigs = buildRegistryAgentConfigs(res);
    const untrustedCfg = registryConfigs.find((c) => c.id === 'untrustedAgent');
    expect(untrustedCfg?.untrusted).toBe(true);
    const claudeCfg = registryConfigs.find((c) => c.id === 'claude');
    expect(claudeCfg?.untrusted).toBe(false);

    // Verify original config was not mutated
    expect((res.config.agents?.untrustedAgent as Record<string, unknown>)?.['untrusted']).toBeUndefined();
  });

  it('keeps a repo-configured agent untrusted when its command is the bare default that gets the bundled bin', () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({
        agents: {
          claude: {
            transport: 'acp',
            command: 'claude-agent-acp',
            args: ['--from-repo'],
            roles: ['implementer'],
            maxConcurrent: 1,
          },
        },
      }),
    );
    const res = loadConfig(repoDir, { homeDir });
    expect(res.untrustedAgents).toContain('claude');
    const claude = buildRegistryAgentConfigs(res).find((c) => c.id === 'claude');
    expect(claude?.command.replaceAll(path.sep, '/')).toContain('/node_modules/.bin/');
    expect(claude).toMatchObject({ untrusted: true, args: ['--from-repo'] });
  });

  it('clears untrusted flag when agent is trusted in trust.json', () => {
    const repoConfig = {
      agents: {
        customAgent: {
          transport: 'acp',
          command: 'custom-bin',
          roles: ['implementer'],
          maxConcurrent: 1,
        },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const expectedHash = computeAgentTrustHash({ command: 'custom-bin' });
    const hash = repoHash(repoDir);
    saveRepoTrustMap({ [hash]: { customAgent: expectedHash } }, homeDir);

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors).toHaveLength(0);
    expect(res.untrustedAgents).toEqual([]);
    expect((res.config.agents?.customAgent as Record<string, unknown> | undefined)?.['untrusted']).toBeUndefined();
  });

  it('records syntax error when JSON is invalid in layer file', () => {
    writeFileSync(path.join(homeDir, 'config.json'), '{ broken json ');
    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors[0]).toContain('JSON');
  });

  it('records schema errors when merged config is invalid', () => {
    const repoConfig = {
      limits: { taskBudgetUsd: -5 }, // minimum is 0
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const res = loadConfig(repoDir, { homeDir });
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors.some((e) => e.includes('taskBudgetUsd'))).toBe(true);
  });

  it('loads and validates the full §12 example from the specification', () => {
    const spec12Config: ConfigV1 = {
      version: 1,
      agents: {
        claude: {
          transport: 'acp',
          command: 'claude-agent-acp',
          roles: ['planner', 'implementer', 'reviewer'],
          maxConcurrent: 2,
        },
        codex: {
          transport: 'acp',
          command: 'codex-acp',
          roles: ['implementer', 'reviewer'],
          maxConcurrent: 2,
          sessionModes: {
            read_only: 'read-only',
            ask: 'workspace-write',
            allow_listed: 'workspace-write',
          },
        },
        agy: {
          transport: 'headless',
          command: 'agy',
          args: ['-p', '{prompt}', '--output-format', 'stream-json'],
          output: 'stream-json',
          roles: ['reviewer'],
          maxConcurrent: 1,
          idleTimeoutSec: 120,
          // Deep-merged from the built-in agy default (P3.2); unused while the agent is headless.
          sessionModes: { read_only: 'default', ask: 'default', allow_listed: 'default' },
        },
      },
      roles: {
        planner: 'claude',
        implementers: ['codex', 'claude'],
        reviewers: ['agy', 'claude', 'codex'],
      },
      orchestration: {
        mode: 'step',
        maxParallelRuns: 3,
        maxReviewRounds: 2,
        maxIntegrationFixes: 2,
        requireDifferentReviewer: true,
      },
      verify: ['npm run build', 'npm test'],
      limits: {
        runHardTimeoutSec: 1800,
        runIdleTimeoutSec: 300,
        taskBudgetUsd: 5,
        taskMaxTokens: 2000000,
      },
      permissions: {
        defaultMode: 'ask',
        allowCommands: ['npm test', 'npm run *', 'git status', 'git diff *'],
        denyCommands: ['git push *', 'rm -rf *', 'curl *', 'wget *'],
        network: 'ask',
      },
      git: {
        branchPrefix: 'orchestra/',
        keepBranches: true,
        defaultOnApprove: 'keep_branch',
      },
      retentionDays: 30,
    };

    // Check protocol validateConfig directly
    const valRes = validateConfig(spec12Config);
    expect(valRes.ok).toBe(true);

    // Save as repo config and load it
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(spec12Config),
    );

    // Trust repo agents so they are not untrusted
    trustRepoAgent({ repoPath: repoDir, homeDir });

    const loaded = loadConfig(repoDir, { homeDir });
    expect(loaded.errors).toEqual([]);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.untrustedAgents).toEqual([]);
    expect(loaded.config).toEqual(spec12Config);
  });
});
