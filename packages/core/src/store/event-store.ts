import type { CoreEvent, EventType } from '@orchestra/protocol';
import type { Db } from './db.ts';

type EventRow = {
  seq: number;
  task_id: string;
  run_id: string | null;
  type: string;
  payload_json: string;
  ts: number;
};

// events.task_id is NOT NULL (spec §6) while global events (e.g. agent.health_changed) have no task.
const NO_TASK = '';

export type EventStore = {
  /** Does not open a transaction: callers that also change state wrap both in `db.transaction`. */
  append(e: Omit<CoreEvent, 'seq'>): CoreEvent;
  /** Events with seq strictly greater than `seq`, ascending, optionally for one task. */
  since(seq: number, taskId?: string, limit?: number): CoreEvent[];
  lastSeq(): number;
};

function toEvent(row: EventRow): CoreEvent {
  const event: CoreEvent = {
    seq: row.seq,
    taskId: row.task_id === NO_TASK ? null : row.task_id,
    type: row.type as EventType,
    ts: row.ts,
    payload: JSON.parse(row.payload_json),
  };
  if (row.run_id !== null) event.runId = row.run_id;
  return event;
}

export function createEventStore(db: Db): EventStore {
  const { sqlite } = db;
  return {
    append(e) {
      const result = sqlite
        .prepare('INSERT INTO events (task_id, run_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
        .run(e.taskId ?? NO_TASK, e.runId ?? null, e.type, JSON.stringify(e.payload ?? null), e.ts);
      return { ...e, seq: Number(result.lastInsertRowid) };
    },

    since(seq, taskId, limit) {
      // Two statements: `(? IS NULL OR task_id = ?)` makes SQLite scan by rowid instead of
      // seeking idx_events_task (task_id, seq), so one task's replay would read the whole log.
      // `?? null`: events.subscribe passes the JSON value through, and null means every task.
      const task = taskId ?? null;
      const rows = (
        task === null
          ? sqlite
              .prepare(
                `SELECT seq, task_id, run_id, type, payload_json, ts FROM events
                 WHERE seq > ? ORDER BY seq LIMIT ?`,
              )
              .all(seq, limit ?? -1)
          : sqlite
              .prepare(
                `SELECT seq, task_id, run_id, type, payload_json, ts FROM events
                 WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
              )
              .all(task, seq, limit ?? -1)
      ) as EventRow[];
      return rows.map(toEvent);
    },

    lastSeq() {
      const row = sqlite
        // sqlite_sequence survives deletion of the newest rows (retention), unlike MAX(seq).
        .prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS seq")
        .get() as { seq: number };
      return row.seq;
    },
  };
}
