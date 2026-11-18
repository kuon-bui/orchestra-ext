export function lastEventSeq(dbPath: string, taskId: string): number;
export function subtaskEventsSince(
  dbPath: string,
  taskId: string,
  sinceSeq: number,
): Array<{ seq: number; type: string; payload_json: string }>;
export function taskStateEventsSince(
  dbPath: string,
  taskId: string,
  sinceSeq: number,
): Array<{ seq: number; type: string; payload_json: string }>;
