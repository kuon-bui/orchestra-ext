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
