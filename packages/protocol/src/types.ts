import type { Complexity, ModelTier, RunKind } from './states.ts';

export type PermissionMode = 'read_only' | 'ask' | 'allow_listed';

export type PlanSubtaskV1 = {
  /** `S1`, `S2`, ... */
  key: string;
  title: string;
  description: string;
  paths: string[];
  acceptance: string[];
  dependsOn: string[];
  preferredAgent?: string;
  complexity?: Complexity;
  preferredModel?: string;
  size?: 'S' | 'M' | 'L';
};

export type PlanV1 = {
  summary: string;
  assumptions?: string[];
  subtasks: PlanSubtaskV1[];
  verify?: string[];
};

export type ReportV1 = {
  status: 'done' | 'partial' | 'blocked';
  summary: string;
  changedFiles: string[];
  testsRun?: string[];
  openQuestions?: string[];
};

export type ReviewIssueV1 = {
  severity: 'blocker' | 'major' | 'minor' | 'nit';
  path?: string;
  line?: number;
  message: string;
  suggestion?: string;
};

export type ReviewV1 = {
  verdict: 'approve' | 'request_changes' | 'reject';
  summary: string;
  issues: ReviewIssueV1[];
  acceptanceCheck: { criterion: string; met: boolean; evidence?: string }[];
};

export type AgentRole = 'planner' | 'implementer' | 'reviewer';

export type AgentConfigV1 = {
  transport: 'acp' | 'headless';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  output?: 'json' | 'stream-json' | 'text';
  /** Headless only: dotted path (`a.b.c`) to the final answer in the JSON output; default `result`. */
  answerPath?: string;
  /** Headless only: arguments for the health check (e.g. `['--version']`); a health check never sends a prompt. */
  healthArgs?: string[];
  roles?: AgentRole[];
  maxConcurrent?: number;
  model?: string;
  modelTiers?: Record<string, { tier: ModelTier; provider?: string }>;
  modelByKind?: Partial<Record<RunKind, string>>;
  idleTimeoutSec?: number;
  hardTimeoutSec?: number;
  /** Maps PermissionMode keys to ACP session mode option values (never 'agent'/'agent-full-access'). */
  sessionModes?: Partial<Record<PermissionMode, string>>;
};

export type ConfigV1 = {
  version: 1;
  agents?: Record<string, AgentConfigV1>;
  roles?: { planner?: string; implementers?: string[]; reviewers?: string[] };
  orchestration?: {
    mode?: 'auto' | 'step';
    maxParallelRuns?: number;
    maxReviewRounds?: number;
    maxIntegrationFixes?: number;
    requireDifferentReviewer?: boolean;
  };
  verify?: string[];
  limits?: {
    runHardTimeoutSec?: number;
    runIdleTimeoutSec?: number;
    taskBudgetUsd?: number;
    taskMaxTokens?: number;
    modelCooldownSec?: number;
  };
  permissions?: {
    defaultMode?: PermissionMode;
    allowCommands?: string[];
    denyCommands?: string[];
    network?: 'ask' | 'allow' | 'deny';
  };
  git?: { branchPrefix?: string; keepBranches?: boolean; defaultOnApprove?: 'keep_branch' | 'merge' };
  retentionDays?: number;
};
