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
