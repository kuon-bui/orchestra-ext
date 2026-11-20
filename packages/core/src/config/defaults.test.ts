import { validateConfig } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from './defaults.ts';

describe('DEFAULT_CONFIG', () => {
  it('validates against config.v1 schema', () => {
    const res = validateConfig(DEFAULT_CONFIG);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.errors.join(', '));
  });

  it('matches spec §12 and §5 defaults', () => {
    expect(DEFAULT_CONFIG.version).toBe(1);

    // Agents: claude, codex and agy (P3), all over ACP
    expect(DEFAULT_CONFIG.agents).toEqual({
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
        sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
      },
      agy: {
        transport: 'acp',
        command: 'agy',
        roles: ['implementer', 'reviewer'],
        maxConcurrent: 2,
        sessionModes: { read_only: 'default', ask: 'default', allow_listed: 'default' },
      },
    });

    // Roles
    expect(DEFAULT_CONFIG.roles).toEqual({
      planner: 'claude',
      implementers: ['codex', 'claude'],
      reviewers: ['claude', 'codex'],
    });

    // Orchestration
    expect(DEFAULT_CONFIG.orchestration).toEqual({
      mode: 'step',
      maxParallelRuns: 3,
      maxReviewRounds: 2,
      maxIntegrationFixes: 2,
      requireDifferentReviewer: true,
    });

    // Verify
    expect(DEFAULT_CONFIG.verify).toEqual([]);

    // Limits
    expect(DEFAULT_CONFIG.limits).toEqual({
      runHardTimeoutSec: 1800,
      runIdleTimeoutSec: 300,
      taskBudgetUsd: 5,
      taskMaxTokens: 2000000,
    });

    // Permissions
    expect(DEFAULT_CONFIG.permissions).toEqual({
      defaultMode: 'ask',
      allowCommands: ['npm test', 'npm run *', 'git status', 'git diff *'],
      denyCommands: ['git push *', 'rm -rf *', 'curl *', 'wget *'],
      network: 'ask',
    });

    // Git
    expect(DEFAULT_CONFIG.git).toEqual({
      branchPrefix: 'orchestra/',
      keepBranches: true,
      defaultOnApprove: 'keep_branch',
    });

    // Retention
    expect(DEFAULT_CONFIG.retentionDays).toBe(30);
  });
});
