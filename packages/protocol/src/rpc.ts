import type { AgentCapabilities, HealthStatus } from './agent.ts';
import type { Complexity, ModelSource, ModelTier, ReviewDecision, RunKind, RunState, SubtaskState, TaskMode, TaskState } from './states.ts';
import type { AgentRole, ConfigV1, PlanV1, ReportV1, ReviewV1 } from './types.ts';

export type ModelPin = { agent?: string; model: string };
export type ModelPins = Partial<Record<RunKind, ModelPin>>;

export type PlanForecast = {
  key: string;
  complexity: Complexity;
  tier: ModelTier | null;
  model?: string;
  modelSource?: ModelSource;
};

export type ClientRef = {
  clientKind: 'cli' | 'ide' | 'probe';
  clientName: string | null;
};

/** Bumped only on breaking changes to this file. */
export const PROTOCOL_VERSION = 1;

export const EVENT_TYPES = [
  'task.created',
  'task.state_changed',
  'plan.proposed',
  'plan.approved',
  'subtask.state_changed',
  'run.started',
  'run.output',
  'run.ended',
  'run.model_changed',
  'permission.requested',
  'permission.resolved',
  'review.completed',
  'integration.result',
  'budget.warning',
  'budget.exceeded',
  'agent.health_changed',
  'ui.reveal_requested',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Params of the single JSON-RPC notification `event`. */
export type CoreEvent = {
  seq: number;
  taskId: string | null;
  runId?: string;
  type: EventType;
  ts: number;
  payload: unknown;
};

export type TaskBudget = { maxUsd?: number; maxTokens?: number; maxDurationSec?: number };

/** How the last integration of a task ended when it did not simply pass (spec section 8, step "Tích hợp"). */
export type TaskIntegration = {
  /** Verification still failed after `maxIntegrationFixes` integrate_fix runs. */
  verifyFailed?: boolean;
  /**
   * Verification was not run: the repo config's `verify` is not trusted yet (`orchestra trust`), or a
   * command matches `permissions.denyCommands`, or an auto-mode plan proposed unapproved verify commands.
   */
  verifyBlocked?: 'untrusted_verify' | 'denied_command' | 'unapproved_plan_verify';
};

/** Coarse step of a task shown on the progress view (spec P4, task progress). */
export type TaskStep = 'plan' | 'approve' | 'implement' | 'integrate' | 'result';

/** Short description of one run, enough to draw a progress row without loading the run itself. */
export type RunBrief = { runId: string; kind: RunKind; agentId: string; state: RunState; round?: number };

/** Most recent visible thing an agent did in a run. */
export type LastActivity = { kind: 'tool_call' | 'message'; text: string; ts: number };

export type TaskProgress = {
  step: TaskStep;
  taskRun?: RunBrief;
  taskLast?: LastActivity;
  subtasks: { subtaskId: string; key: string; state: SubtaskState; run?: RunBrief; last?: LastActivity }[];
};

export type TaskRecord = {
  id: string;
  title: string;
  description: string;
  state: TaskState;
  mode: TaskMode;
  baseCommit: string;
  integrationBranch: string;
  /** Agent chosen to plan this task; absent means the configured planner role. */
  plannerAgent?: string;
  scope?: string[];
  budget?: TaskBudget;
  /** Set when the task reached `awaiting_user_review` with verification failed or blocked. */
  integration?: TaskIntegration;
  models?: ModelPins;
  createdByKind?: 'cli' | 'ide' | 'probe' | null;
  createdByName?: string | null;
  /** State the task was in when it failed; set only while `state` is `failed` (enables Continue). */
  failedFrom?: TaskState;
  /** Why the task failed; set together with `failedFrom`. */
  failedReason?: string;
  /** Live progress summary; filled by `task.list` / `task.get` on cores that support it. */
  progress?: TaskProgress;
  createdAt: number;
  updatedAt: number;
};

export type PlanRecord = {
  id: string;
  taskId: string;
  version: number;
  authorAgent: string;
  body: PlanV1;
  status: 'proposed' | 'approved' | 'superseded';
  createdAt: number;
  /** Client that approved this plan; null/absent when the planner auto-approved it or before P3.3. */
  approvedByKind?: 'cli' | 'ide' | 'probe' | null;
  approvedByName?: string | null;
};

export type SubtaskRecord = {
  id: string;
  taskId: string;
  planId: string;
  key: string;
  title: string;
  spec: { description: string; paths: string[]; acceptance: string[] };
  dependsOn: string[];
  state: SubtaskState;
  assignedAgent?: string;
  branch?: string;
  worktreePath?: string;
  reviewRound: number;
  headCommit?: string;
  /** The integration-branch tip the worktree was created from; a review diffs against it. */
  baseCommit?: string;
  /** The implementer's last valid `report.v1`. */
  report?: ReportV1;
};

export type RunRecord = {
  id: string;
  taskId: string;
  subtaskId?: string;
  kind: RunKind;
  agentId: string;
  sessionId?: string;
  state: RunState;
  model?: string;
  modelRequested?: string;
  modelSource?: ModelSource;
  stopReason?: string;
  finalText?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  startedAt?: number;
  endedAt?: number;
};

export type ReviewRecord = {
  id: string;
  subtaskId: string;
  runId: string;
  round: number;
  verdict: ReviewV1['verdict'];
  body: ReviewV1;
};

export type TaskDetail = {
  task: TaskRecord;
  plans: PlanRecord[];
  subtasks: SubtaskRecord[];
  runs: RunRecord[];
  reviews: ReviewRecord[];
};

export type AgentModelInfo = {
  id: string;
  tier?: ModelTier;
  provider: string;
  cooldownUntil?: number;
};

export type AgentInfo = {
  id: string;
  transport: 'acp' | 'headless';
  roles: AgentRole[];
  health: HealthStatus;
  capabilities?: AgentCapabilities;
  version?: string;
  models?: AgentModelInfo[];
};

export type DiffEntry = {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  leftRef: string;
  rightRef: string;
};

export type UiView = 'board' | 'plan' | 'timeline' | 'diff';

/** Chat assistants whose project-scope files `chatHosts.*` can write (P3.4). */
export type ChatHostId = 'claude-code' | 'codex' | 'copilot-vscode' | 'copilot-jetbrains';

export type ChatHostFileChange = {
  /** Repo-relative, forward slashes. */
  path: string;
  /** Selected hosts that use this file. */
  hosts: ChatHostId[];
  /** `null` when the file does not exist (before) or will not exist (after). */
  before: string | null;
  after: string | null;
  changed: boolean;
  /** sha256 hex of `before`, `''` when absent; sent back in `chatHosts.apply` `expected`. */
  beforeHash: string;
};

/**
 * Result of installing the `orchestra` shim (a copy of the core binary): `newer-kept` when a newer core already
 * owns it, `locked` when it is in use (Windows), `script` when running from source (dev only).
 */
export type ShimStatus = 'written' | 'up-to-date' | 'newer-kept' | 'locked' | 'script';

export type RpcMethods = {
  hello: {
    params: {
      token: string;
      clientName: string;
      clientVersion: string;
      protocolVersion: number;
      workspaceRoot: string;
      clientKind?: 'cli' | 'ide' | 'probe';
    };
    result: { coreVersion: string; protocolVersion: number; capabilities: string[] };
  };
  'agents.list': { params: Record<string, never>; result: AgentInfo[] };
  'agents.check': { params: { agentId: string }; result: HealthStatus };
  'task.create': {
    params: {
      title: string;
      description: string;
      mode: TaskMode;
      scope?: string[];
      budget?: TaskBudget;
      plannerAgent?: string;
      models?: ModelPins;
      /** Idempotency key: a retry with the same value returns the original taskId. */
      clientRequestId?: string;
    };
    result: { taskId: string };
  };
  'task.list': {
    params: { state?: TaskState; limit?: number; cursor?: string };
    result: { items: TaskRecord[]; nextCursor: string | null };
  };
  'task.get': { params: { taskId: string }; result: TaskDetail };
  'task.pause': { params: { taskId: string }; result: null };
  'task.resume': { params: { taskId: string; budget?: TaskBudget }; result: null };
  'task.cancel': { params: { taskId: string }; result: null };
  'task.continue': {
    params: {
      taskId: string;
      plannerAgent?: string;
      models?: ModelPins;
      /** Run kinds whose stored pins are removed before `models` is merged; a kind in both is InvalidParams. */
      clearModels?: RunKind[];
      budget?: TaskBudget;
      confirmMainRepo?: boolean;
    };
    result: null;
  };
  'task.events': {
    params: { taskId: string; afterSeq?: number; limit?: number };
    result: { events: CoreEvent[]; nextSeq: number | null };
  };
  'plan.update': {
    params: { taskId: string; baseVersion: number; body: PlanV1 };
    result: { version: number };
  };
  'plan.approve': { params: { taskId: string; version: number }; result: null };
  'plan.forecast': { params: { taskId: string; version: number }; result: PlanForecast[] };
  'subtask.retry': { params: { subtaskId: string; agentId?: string }; result: { runId: string } };
  'subtask.reassign': { params: { subtaskId: string; agentId: string }; result: null };
  'subtask.skip': { params: { subtaskId: string; reason: string }; result: null };
  'run.cancel': { params: { runId: string }; result: null };
  // Provenance (who answered, created or decided) comes from the connection's hello, never from params.
  'permission.respond': { params: { requestId: string; optionId: string }; result: null };
  'review.decide': {
    params: {
      taskId: string;
      decision: ReviewDecision;
      feedback?: string;
      targetBranch?: string;
    };
    result: null;
  };
  'diff.list': { params: { taskId: string; subtaskId?: string }; result: DiffEntry[] };
  'file.readAtRef': { params: { ref: string; path: string }; result: { content: string } };
  'events.subscribe': {
    params: { taskId?: string; sinceSeq?: number };
    /**
     * `lastSeq` (P2.19) is the newest event seq when the call was handled: replayed events are at or below it, live
     * ones above. Optional because an older core does not send it.
     */
    result: { subscriptionId: string; lastSeq?: number };
  };
  'transcript.get': {
    params: { runId: string; offset?: number; limit?: number };
    result: { lines: string[] };
  };
  'config.get': { params: Record<string, never>; result: { config: ConfigV1; errors: string[] } };
  'config.reload': { params: Record<string, never>; result: { config: ConfigV1; errors: string[] } };
  'ui.reveal': { params: { taskId: string; view?: UiView }; result: null };
  'chatHosts.preview': {
    params: { scope: 'project'; hosts: ChatHostId[]; disconnect?: boolean };
    result: { files: ChatHostFileChange[]; shim: { path: string; onPath: boolean } };
  };
  'chatHosts.apply': {
    params: {
      scope: 'project';
      hosts: ChatHostId[];
      disconnect?: boolean;
      expected: { path: string; beforeHash: string }[];
    };
    /** `shim` is absent on disconnect: the shim is only installed when connecting. */
    result: { written: string[]; shim?: { path: string; status: ShimStatus; onPath: boolean } };
  };
};

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]['params'];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]['result'];

// Record keys force this list to stay in sync with RpcMethods at compile time.
const methodNames: Record<RpcMethodName, true> = {
  hello: true,
  'agents.list': true,
  'agents.check': true,
  'task.create': true,
  'task.list': true,
  'task.get': true,
  'task.pause': true,
  'task.resume': true,
  'task.cancel': true,
  'task.continue': true,
  'task.events': true,
  'plan.update': true,
  'plan.approve': true,
  'plan.forecast': true,
  'subtask.retry': true,
  'subtask.reassign': true,
  'subtask.skip': true,
  'run.cancel': true,
  'permission.respond': true,
  'review.decide': true,
  'diff.list': true,
  'file.readAtRef': true,
  'events.subscribe': true,
  'transcript.get': true,
  'config.get': true,
  'config.reload': true,
  'ui.reveal': true,
  'chatHosts.preview': true,
  'chatHosts.apply': true,
};
export const RPC_METHODS = Object.keys(methodNames) as RpcMethodName[];
