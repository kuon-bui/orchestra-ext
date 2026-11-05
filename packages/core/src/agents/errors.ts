export type RunTimeoutKind = 'idle' | 'hard';

/** The prompt exceeded `idleTimeoutMs` / `hardTimeoutMs`; RunManager marks the run `timed_out`. */
export class RunTimeoutError extends Error {
  readonly kind: RunTimeoutKind;
  readonly timeoutMs: number;
  /** True when the agent ignored `session/cancel` for the whole grace period and was killed. */
  readonly killed: boolean;

  constructor(kind: RunTimeoutKind, timeoutMs: number, killed: boolean) {
    super(`agent ${kind} timeout after ${timeoutMs} ms${killed ? ' (process killed)' : ''}`);
    this.name = 'RunTimeoutError';
    this.kind = kind;
    this.timeoutMs = timeoutMs;
    this.killed = killed;
  }
}

/** The agent process exited without Orchestra asking it to. */
export class AgentCrashedError extends Error {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Last stderr lines, oldest first. */
  readonly stderrTail: string[];

  constructor(exitCode: number | null, signal: string | null, stderrTail: string[]) {
    super(`agent exited unexpectedly (${signal === null ? `exit code ${exitCode}` : `signal ${signal}`})`);
    this.name = 'AgentCrashedError';
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderrTail = stderrTail;
  }
}

/** The agent answered an ACP request (typically `session/prompt`) with a JSON-RPC error. */
export class AgentRequestError extends Error {
  readonly method: string;
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, message: string, code?: number, data?: unknown) {
    super(`${method} failed: ${message}`);
    this.name = 'AgentRequestError';
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

export type ModelSelectionErrorReason = 'model_unavailable' | 'model_mismatch' | 'model_unsupported';

export class ModelSelectionError extends Error {
  readonly reason: ModelSelectionErrorReason;
  readonly requested: string;
  readonly actual?: string;
  readonly details?: unknown;

  constructor(
    reason: ModelSelectionErrorReason,
    requested: string,
    actual?: string,
    details?: unknown,
  ) {
    super(`model selection failed: ${reason} (requested: ${requested}${actual ? `, actual: ${actual}` : ''})`);
    this.name = 'ModelSelectionError';
    this.reason = reason;
    this.requested = requested;
    this.actual = actual;
    this.details = details;
  }
}
