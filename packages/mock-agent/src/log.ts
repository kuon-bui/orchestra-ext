// stdout carries JSON-RPC; everything diagnostic goes to stderr as JSON lines (core captures it in the transcript).
export function log(entry: Record<string, unknown>): void {
  process.stderr.write(JSON.stringify(entry) + '\n');
}
