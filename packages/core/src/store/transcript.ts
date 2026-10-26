import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { repoDataDir } from '../util/paths.ts';
import { stringifyRedacted } from '../util/redact.ts';

export type TranscriptRecord = {
  ts: number;
  dir: 'in' | 'out' | 'event';
  data: unknown;
};

export type TranscriptWriter = {
  readonly path: string;
  /** Serialises and redacts immediately; the line only reaches disk on flush (or when the buffer is large). */
  write(record: TranscriptRecord): void;
  flush(): void;
  /** Flushes, then rejects further writes. Idempotent. */
  close(): void;
};

const AUTO_FLUSH_BYTES = 64 * 1024;

// runId becomes a file name; ULIDs always satisfy this.
function transcriptPath(repoPath: string, runId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`invalid runId: ${runId}`);
  return path.join(repoDataDir(repoPath), 'transcripts', `${runId}.jsonl`);
}

export function createTranscriptWriter(repoPath: string, runId: string): TranscriptWriter {
  const file = transcriptPath(repoPath, runId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let buffer: string[] = [];
  let bufferedBytes = 0;
  let closed = false;

  function flush(): void {
    if (buffer.length === 0) return;
    appendFileSync(file, buffer.join(''), { mode: 0o600 });
    // Cleared only after a successful append so a failed flush can be retried without losing lines.
    buffer = [];
    bufferedBytes = 0;
  }

  return {
    path: file,
    write(record) {
      if (closed) throw new Error(`transcript ${runId} is closed`);
      const line = `${stringifyRedacted({ ts: record.ts, dir: record.dir, data: record.data })}\n`;
      buffer.push(line);
      bufferedBytes += line.length;
      if (bufferedBytes >= AUTO_FLUSH_BYTES) flush();
    },
    flush,
    close() {
      if (closed) return;
      flush();
      closed = true;
    },
  };
}

/** `offset`/`limit` count lines. A missing file reads as empty; a torn final line (crash mid-append) is skipped. */
export function readTranscript(
  repoPath: string,
  runId: string,
  offset = 0,
  limit = Number.POSITIVE_INFINITY,
): TranscriptRecord[] {
  const file = transcriptPath(repoPath, runId);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const records: TranscriptRecord[] = [];
  const end = Math.min(lines.length, offset + limit);
  for (let i = offset; i < end; i++) {
    try {
      records.push(JSON.parse(lines[i] as string) as TranscriptRecord);
    } catch (err) {
      if (i === lines.length - 1) break;
      throw err;
    }
  }
  return records;
}
