import type {
  AgentCapabilities,
  AgentEvent,
  HealthStatus,
  PromptInput,
  SessionOptions,
} from '@orchestra/protocol';

/**
 * Why the env is prepared: a health `probe` (agents.list, the scheduler) must never install anything; an explicit
 * `check` (agents.check, the Agents screen button, `orchestra.checkAgents`) may start an install in the background;
 * a `launch` (startSession for a run) installs what is missing and waits for it.
 */
export type PrepareMode = 'probe' | 'check' | 'launch';

/** A background install (the one-time Claude Code download), as it goes. */
export type InstallStatus =
  | { state: 'progress'; detail: string }
  | { state: 'failed'; detail: string; hint?: string }
  | { state: 'done' };

export type PrepareContext = {
  mode: PrepareMode;
  log?: (message: string) => void;
  /** Progress, failure and end of an install this preparation started or joined. */
  onInstallStatus?: (status: InstallStatus) => void;
};

/** Env computed right before an agent launch (see `AgentConfig.prepareEnv`). */
export type PreparedEnv = {
  env?: Record<string, string>;
  /**
   * The agent cannot work: the health check reports it instead of launching the agent. `deferred`: not now, but a
   * launch installs what is missing (health says `installOnLaunch`, and the agent stays selectable).
   */
  problem?: { detail: string; hint: string; deferred?: boolean };
  /** Replaces the agent's own hint for this launch (e.g. how to sign in when there is no `claude` command). */
  hint?: string;
};

export interface AgentAdapter {
  readonly id: string;
  /** Best known so far; refreshed by `healthCheck()` and `startSession()` from the agent's `initialize`. */
  readonly capabilities: AgentCapabilities;
  healthCheck(): Promise<HealthStatus>;
  startSession(opts: StartSessionOptions, hooks: SessionHooks): Promise<AgentSession>;
}

export type StartSessionOptions = SessionOptions & {
  /**
   * Agent session id from an earlier run (the review-fix loop). Used with `session/load` when the agent
   * supports it (`capabilities.loadSession`); otherwise a fresh session is opened.
   */
  resumeSessionId?: string;
  /** Per-run overrides of the adapter's prompt timeouts (milliseconds). */
  timeouts?: { idleTimeoutMs?: number; hardTimeoutMs?: number };
};

/**
 * Ending a prompt: the iterable's last event is `done`, except when the agent process dies on its own
 * (`AgentCrashedError` is thrown instead). On a timeout the iterable yields `done{stopReason:'error'}`
 * and then throws `RunTimeoutError`; a JSON-RPC error answering `session/prompt` throws
 * `AgentRequestError`. Iterate to completion (do not `break` on `done`) to see those errors.
 * Iteration is lazy: `session/prompt` is sent when the first event is requested.
 */
export interface AgentSession {
  readonly sessionId: string;
  readonly pid: number;
  readonly model?: string;
  readonly models?: string[];
  prompt(input: PromptInput, signal: AbortSignal): AsyncIterable<AgentEvent>;
  /** Sends `session/cancel`; if the agent has not ended the turn after the grace period, kills it. */
  cancel(): Promise<void>;
  /** Kills the agent's process tree (and any terminals it started) if still alive. Idempotent. */
  close(): Promise<void>;
}

export type PermissionRequest = Omit<Extract<AgentEvent, { kind: 'permission_request' }>, 'kind'>;
export type PermissionDecision = { optionId: string } | { cancelled: true };
export type PolicyVerdict = 'allow' | 'deny';

export type TerminalRequest = {
  command: string;
  args: string[];
  /** Real path inside the worktree (already checked). */
  cwd: string;
  /**
   * Environment entries the agent asked for, as given (empty when none). They are merged over core's
   * env for the spawned process only; the command itself is always resolved with core's PATH.
   * Keys such as PATH, NODE_OPTIONS or GIT_CONFIG_PARAMETERS can change what an allowed command does.
   */
  env: Record<string, string>;
};

/**
 * Policy lives with the caller (PermissionBroker); the adapter only enforces the worktree boundary and
 * asks these hooks. A hook that throws counts as a denial (or a cancelled permission request).
 */
export type SessionHooks = {
  /**
   * Called after the matching `permission_request` event has been queued. `signal` aborts when the
   * prompt is cancelled or times out; the request is then answered `cancelled` regardless.
   */
  onPermission(req: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision>;
  /** `path` is the resolved real path, already verified to be inside the worktree. */
  onFsRead(path: string): PolicyVerdict | Promise<PolicyVerdict>;
  onFsWrite(path: string): PolicyVerdict | Promise<PolicyVerdict>;
  /** Asked before every `terminal/create`; the command only runs on `'allow'`. */
  onTerminal(req: TerminalRequest): PolicyVerdict | Promise<PolicyVerdict>;
  /** Pid of the spawned agent process (store it to reap orphans after a core crash). */
  onProcess?(pid: number): void;
  /** One line of the agent's stderr (for the transcript). */
  onStderr?(line: string): void;
  /** `session/update` kinds with no `AgentEvent` mapping (mode changes, notices, …), for the transcript. */
  onUnmappedUpdate?(update: unknown): void;
};
