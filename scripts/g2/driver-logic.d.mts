export function retryAccepted(
  events: Array<{ seq: number; type: string; payload_json: string }>,
  key: string,
  sinceSeq: number,
): boolean;
export function retryStep(
  retried: Array<{ key: string; accepted: boolean }>,
  key: string,
): { action: 'retry' } | { action: 'stop'; reason: string };
export function cleanupInstructions(o: {
  platform: string;
  idePid?: number;
  corePid?: number;
  tmpRoot: string;
  repoPath: string;
}): string;
export function clickAnsweringPermissions(
  deps: {
    answerPermission: () => Promise<boolean>;
    rawClick: (selector: string, timeout: number) => Promise<void>;
  },
  selector: string,
): Promise<void>;
export function pollRetryAccepted(o: {
  read: (sinceSeq: number) => Array<{ seq: number; type: string; payload_json: string }>;
  key: string;
  sinceSeq: number;
  timeoutMs: number;
  log: (msg: string) => void;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  intervalMs?: number;
}): Promise<boolean>;
export type PauseInfo = { budget: boolean; reason: string; metric?: string; current?: number; limit?: number };
export type BudgetResume = { metric: string; current?: number; limit?: number; newLimit: number };
export const MAX_BUDGET_RESUMES: number;
export function parsePause(payload: string | Record<string, unknown>): PauseInfo;
export function pendingPause(
  rows: Array<{ seq: number; type: string; payload_json: string }>,
): (PauseInfo & { seq: number }) | null;
export function budgetResumeStep(
  budgetResumes: BudgetResume[],
  pause: PauseInfo,
): { action: 'resume' } | { action: 'stop'; reason: string };
export function resumeAccepted(
  rows: Array<{ seq: number; type: string; payload_json: string }>,
  sinceSeq: number,
): boolean;
export function pollResumeAccepted(o: {
  read: (sinceSeq: number) => Array<{ seq: number; type: string; payload_json: string }>;
  sinceSeq: number;
  timeoutMs: number;
  log: (msg: string) => void;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  intervalMs?: number;
}): Promise<boolean>;
