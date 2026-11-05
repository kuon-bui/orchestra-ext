export const TASK_STATES = [
  'draft',
  'planning',
  'awaiting_plan_approval',
  'running',
  'integrating',
  'awaiting_user_review',
  'completed',
  'paused',
  'cancelled',
  'failed',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const SUBTASK_STATES = [
  'pending',
  'ready',
  'in_progress',
  'in_review',
  'changes_requested',
  'approved',
  'merged',
  'blocked',
  'skipped',
  'cancelled',
  'failed',
] as const;
export type SubtaskState = (typeof SUBTASK_STATES)[number];

export const RUN_STATES = [
  'queued',
  'starting',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
] as const;
export type RunState = (typeof RUN_STATES)[number];

export const RUN_KINDS = ['plan', 'implement', 'review', 'fix', 'integrate_fix'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const TASK_MODES = ['auto', 'step'] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const REVIEW_DECISIONS = ['merge', 'keep_branch', 'request_changes', 'reject'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const MODEL_TIERS = ['quality', 'balanced', 'fast'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const COMPLEXITIES = ['low', 'medium', 'high'] as const;
export type Complexity = (typeof COMPLEXITIES)[number];

export const MODEL_SOURCES = ['task', 'plan', 'config', 'auto', 'default'] as const;
export type ModelSource = (typeof MODEL_SOURCES)[number];

