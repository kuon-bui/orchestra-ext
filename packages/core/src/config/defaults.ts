import type { ConfigV1 } from '@orchestra/protocol';

/**
 * Core default configuration based on spec §12 and §5 table.
 */
export const DEFAULT_CONFIG: ConfigV1 = {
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
    // P3: no `args` here; the built-in launch adds `acp` (a user command keeps only its own args).
    agy: {
      transport: 'acp',
      command: 'agy',
      roles: ['implementer', 'reviewer'],
      maxConcurrent: 2,
      sessionModes: { read_only: 'default', ask: 'default', allow_listed: 'default' },
    },
  },
  roles: {
    planner: 'claude',
    implementers: ['codex', 'claude'],
    reviewers: ['claude', 'codex'],
  },
  orchestration: {
    mode: 'step',
    maxParallelRuns: 3,
    maxReviewRounds: 2,
    maxIntegrationFixes: 2,
    requireDifferentReviewer: true,
  },
  verify: [],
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
