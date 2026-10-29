export const ErrorCodes = {
  Unauthorized: -32001,
  NotFound: -32002,
  InvalidState: -32003,
  PlanInvalid: -32004,
  AgentUnavailable: -32005,
  VersionConflict: -32006,
  NoIdeClient: -32007,
  InvalidParams: -32602,
} as const;
export type ErrorName = keyof typeof ErrorCodes;
export type ErrorCode = (typeof ErrorCodes)[ErrorName];

export class OrchestraError extends Error {
  readonly code: ErrorCode;
  readonly data?: unknown;

  constructor(code: ErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = 'OrchestraError';
    this.code = code;
    this.data = data;
  }
}
