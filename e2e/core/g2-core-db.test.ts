import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lastEventSeq, subtaskEventsSince } from '../../scripts/g2/core-db.mjs';

describe('G2 driver core DB queries', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'g2-core-db-'));
    dbPath = path.join(dir, 'orchestra.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, task_id TEXT, type TEXT, payload_json TEXT)');
    const insert = db.prepare('INSERT INTO events (seq, task_id, type, payload_json) VALUES (?, ?, ?, ?)');
    insert.run(1, 't1', 'task.created', '{}');
    insert.run(2, 't1', 'agent.event', JSON.stringify({ blob: 'x'.repeat(10_000) }));
    insert.run(3, 't1', 'subtask.state_changed', JSON.stringify({ key: 'S1', to: 'failed' }));
    insert.run(4, 't2', 'subtask.state_changed', JSON.stringify({ key: 'S1', to: 'ready' }));
    insert.run(5, 't1', 'subtask.state_changed', JSON.stringify({ key: 'S1', from: 'failed', to: 'ready' }));
    insert.run(6, 't1', 'run.started', '{}');
    db.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lastEventSeq is the highest seq of the task, 0 for an unknown task or a missing DB', () => {
    expect(lastEventSeq(dbPath, 't1')).toBe(6);
    expect(lastEventSeq(dbPath, 'nope')).toBe(0);
    expect(lastEventSeq(path.join(dir, 'missing.db'), 't1')).toBe(0);
  });

  it('subtaskEventsSince returns only subtask.state_changed rows of the task after the given seq', () => {
    expect(subtaskEventsSince(dbPath, 't1', 0).map((e) => e.seq)).toEqual([3, 5]);
    expect(subtaskEventsSince(dbPath, 't1', 3).map((e) => e.seq)).toEqual([5]);
    expect(subtaskEventsSince(dbPath, 't1', 5)).toEqual([]);
    expect(subtaskEventsSince(path.join(dir, 'missing.db'), 't1', 0)).toEqual([]);
  });
});
