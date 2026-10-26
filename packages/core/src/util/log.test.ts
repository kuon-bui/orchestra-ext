import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger, createTestLogger } from './log.ts';

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-log-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-03-10T12:00:00Z');

function readLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l));
}

describe('createLogger', () => {
  it('writes JSON lines to <home>/logs/core-YYYY-MM-DD.log by default', () => {
    const log = createLogger({ clock: () => T0 });
    log.info('hello', { taskId: 't1', n: 2 });
    const file = path.join(process.env.ORCHESTRA_HOME!, 'logs', 'core-2026-03-10.log');
    expect(readLines(file)).toEqual([{ ts: T0, level: 'info', msg: 'hello', taskId: 't1', n: 2 }]);
  });

  it('filters by level (default info)', () => {
    const dir = path.join(tmp, 'logs');
    const log = createLogger({ dir, clock: () => T0 });
    log.debug('no');
    log.warn('yes');
    const lines = readLines(path.join(dir, 'core-2026-03-10.log'));
    expect(lines.map((l) => l.msg)).toEqual(['yes']);

    const verbose = createLogger({ dir: path.join(tmp, 'v'), clock: () => T0, level: 'debug' });
    verbose.debug('now');
    expect(readLines(path.join(tmp, 'v', 'core-2026-03-10.log')).map((l) => l.msg)).toEqual(['now']);
  });

  it('child binds ids, merges fields, and cannot be overridden into reserved keys', () => {
    const dir = path.join(tmp, 'logs');
    const log = createLogger({ dir, clock: () => T0 })
      .child({ taskId: 't', runId: 'r' })
      .child({ agentId: 'a' });
    log.error('boom', { level: 'debug', ts: 0, extra: true });
    expect(readLines(path.join(dir, 'core-2026-03-10.log'))).toEqual([
      { taskId: 't', runId: 'r', agentId: 'a', extra: true, ts: T0, level: 'error', msg: 'boom' },
    ]);
  });

  it('redacts secrets in messages and fields', () => {
    const dir = path.join(tmp, 'logs');
    const secret = `sk-ant-api03-${'a1B2'.repeat(10)}`;
    createLogger({ dir, clock: () => T0 }).info(`key ${secret}`, {
      nested: { env: [secret] },
      err: new Error(secret),
    });
    const raw = readFileSync(path.join(dir, 'core-2026-03-10.log'), 'utf8');
    expect(raw).not.toContain(secret);
    expect(raw).toContain('[REDACTED:anthropic]');
  });

  it('survives fields that cannot be serialised', () => {
    const dir = path.join(tmp, 'logs');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    createLogger({ dir, clock: () => T0 }).info('x', { circular });
    expect(readLines(path.join(dir, 'core-2026-03-10.log'))[0]).toMatchObject({ msg: 'x', level: 'info' });
  });

  it('deletes log files older than 7 days when opened, leaving others alone', () => {
    const dir = path.join(tmp, 'logs');
    mkdirSync(dir, { recursive: true });
    const day = (offset: number) => `core-${new Date(T0 - offset * DAY).toISOString().slice(0, 10)}.log`;
    for (const name of [day(30), day(8), day(7), day(1), 'other.txt', 'core-notes.log']) {
      writeFileSync(path.join(dir, name), '{}\n');
    }
    createLogger({ dir, clock: () => T0 });
    expect(readdirSync(dir).sort()).toEqual([day(7), day(1), 'other.txt', 'core-notes.log'].sort());
  });

  it('prunes again and starts a new file when the day rolls over', () => {
    const dir = path.join(tmp, 'logs');
    let now = T0;
    const log = createLogger({ dir, clock: () => now });
    log.info('day one');
    // Created after open, so only a roll-over prune can remove it.
    const stale = path.join(dir, 'core-2026-03-02.log');
    writeFileSync(stale, '{}\n');
    now = T0 + DAY;
    log.info('day two');
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['core-2026-03-10.log', 'core-2026-03-11.log']);
  });
});

describe('createTestLogger', () => {
  it('captures redacted lines in memory', () => {
    const log = createTestLogger({ clock: () => 5 });
    log.child({ runId: 'r1' }).warn(`Bearer ${'a1B2'.repeat(8)}`, { k: 1 });
    expect(log.lines.map((l) => JSON.parse(l))).toEqual([
      { runId: 'r1', k: 1, ts: 5, level: 'warn', msg: 'Bearer [REDACTED:bearer]' },
    ]);
  });
});
