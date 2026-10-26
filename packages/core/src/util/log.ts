import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { orchestraHome } from './paths.ts';
import { stringifyRedacted } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export type Logger = {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Binds fields (typically `taskId`/`runId`/`agentId`) onto every line of the returned logger. */
  child(fields: LogFields): Logger;
};

export type LoggerOptions = {
  /** Defaults to `<orchestra home>/logs`. */
  dir?: string;
  clock?: () => number;
  level?: LogLevel;
};

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FILE_RE = /^core-(\d{4}-\d{2}-\d{2})\.log$/;

// UTC, so file boundaries do not depend on the machine's time zone.
function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Deletes `core-YYYY-MM-DD.log` files dated more than 7 days before `now`. */
function pruneOldLogs(dir: string, now: number): void {
  const oldest = Date.parse(`${dayOf(now)}T00:00:00Z`) - RETENTION_DAYS * DAY_MS;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = FILE_RE.exec(name);
    if (match && Date.parse(`${match[1]}T00:00:00Z`) < oldest) {
      try {
        rmSync(path.join(dir, name), { force: true });
      } catch {
        // Another process may hold it open (Windows); the next start retries.
      }
    }
  }
}

type Sink = (line: string, now: number) => void;

function makeLogger(sink: Sink, clock: () => number, minLevel: LogLevel, bound: LogFields): Logger {
  function emit(level: LogLevel, msg: string, fields?: LogFields): void {
    if (RANK[level] < RANK[minLevel]) return;
    const now = clock();
    let line: string;
    try {
      // Reserved keys last so caller fields cannot overwrite them.
      line = stringifyRedacted({ ...bound, ...fields, ts: now, level, msg });
    } catch {
      line = stringifyRedacted({ ts: now, level, msg, logError: 'fields not serialisable' });
    }
    sink(line, now);
  }
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (fields) => makeLogger(sink, clock, minLevel, { ...bound, ...fields }),
  };
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const dir = options.dir ?? path.join(orchestraHome(), 'logs');
  const clock = options.clock ?? Date.now;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneOldLogs(dir, clock());
  let currentDay = dayOf(clock());

  const sink: Sink = (line, now) => {
    try {
      const day = dayOf(now);
      if (day !== currentDay) {
        currentDay = day;
        pruneOldLogs(dir, now);
      }
      appendFileSync(path.join(dir, `core-${day}.log`), `${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must never take the core down, and there is nowhere left to report this.
    }
  };
  return makeLogger(sink, clock, options.level ?? 'info', {});
}

export type TestLogger = Logger & { lines: string[] };

/** In-memory logger for tests; `lines` holds the redacted JSON lines. */
export function createTestLogger(options: Pick<LoggerOptions, 'clock' | 'level'> = {}): TestLogger {
  const lines: string[] = [];
  const logger = makeLogger(
    (line) => lines.push(line),
    options.clock ?? Date.now,
    options.level ?? 'debug',
    {},
  );
  return Object.assign(logger, { lines });
}
