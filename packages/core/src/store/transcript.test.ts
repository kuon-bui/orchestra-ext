import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../util/ids.ts';
import { createTranscriptWriter, readTranscript } from './transcript.ts';

let tmp: string;
let repo: string;
let savedHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-transcript-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const secret = `sk-ant-api03-${'a1B2'.repeat(10)}`;

describe('transcript', () => {
  it('writes redacted, valid JSON lines under the repo data dir after flush', () => {
    const runId = newId();
    const w = createTranscriptWriter(repo, runId);
    expect(w.path).toContain(`${path.sep}transcripts${path.sep}${runId}.jsonl`);
    w.write({ ts: 1, dir: 'out', data: { jsonrpc: '2.0', method: 'x', params: { env: `KEY=${secret}` } } });
    w.write({ ts: 2, dir: 'event', data: 'plain\nmultiline text' });
    w.flush();

    const raw = readFileSync(w.path, 'utf8');
    expect(raw).not.toContain(secret);
    const lines = raw.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      {
        ts: 1,
        dir: 'out',
        data: { jsonrpc: '2.0', method: 'x', params: { env: 'KEY=[REDACTED:anthropic]' } },
      },
      { ts: 2, dir: 'event', data: 'plain\nmultiline text' },
    ]);
    w.close();
  });

  it('buffers until flush and loses no lines on close', () => {
    const runId = newId();
    const w = createTranscriptWriter(repo, runId);
    w.write({ ts: 1, dir: 'in', data: 1 });
    expect(readTranscript(repo, runId)).toEqual([]);
    w.write({ ts: 2, dir: 'in', data: 2 });
    w.close();
    w.close();
    expect(readFileSync(w.path, 'utf8').trimEnd().split('\n')).toHaveLength(2);
    expect(() => w.write({ ts: 3, dir: 'in', data: 3 })).toThrow(/closed/);
  });

  it('flushes on its own when the buffer grows large', () => {
    const w = createTranscriptWriter(repo, newId());
    w.write({ ts: 1, dir: 'in', data: 'x'.repeat(100_000) });
    expect(readFileSync(w.path, 'utf8').length).toBeGreaterThan(100_000);
    w.close();
  });

  it('appends across writers for the same run', () => {
    const runId = newId();
    for (const ts of [1, 2]) {
      const w = createTranscriptWriter(repo, runId);
      w.write({ ts, dir: 'in', data: ts });
      w.close();
    }
    expect(readTranscript(repo, runId).map((r) => r.ts)).toEqual([1, 2]);
  });

  it('reads with offset and limit counted in lines', () => {
    const runId = newId();
    const w = createTranscriptWriter(repo, runId);
    for (let i = 0; i < 5; i++) w.write({ ts: i, dir: 'event', data: { i } });
    w.close();
    expect(readTranscript(repo, runId, 1, 2).map((r) => r.ts)).toEqual([1, 2]);
    expect(readTranscript(repo, runId, 3, 100).map((r) => r.ts)).toEqual([3, 4]);
    expect(readTranscript(repo, runId, 9, 10)).toEqual([]);
    expect(readTranscript(repo, runId).map((r) => r.ts)).toEqual([0, 1, 2, 3, 4]);
  });

  it('returns nothing for an unknown run and skips a torn final line', () => {
    expect(readTranscript(repo, newId(), 0, 10)).toEqual([]);
    const runId = newId();
    const w = createTranscriptWriter(repo, runId);
    w.write({ ts: 1, dir: 'in', data: 1 });
    w.close();
    writeFileSync(w.path, '{"ts":2,"dir":"in","da', { flag: 'a' });
    expect(readTranscript(repo, runId, 0, 10).map((r) => r.ts)).toEqual([1]);
  });

  it('rejects run ids that are not plain file names', () => {
    expect(() => createTranscriptWriter(repo, '../evil')).toThrow(/invalid runId/);
    expect(() => readTranscript(repo, 'a/b', 0, 1)).toThrow(/invalid runId/);
  });
});
