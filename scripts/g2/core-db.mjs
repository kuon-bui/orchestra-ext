// Read-only queries on the core's orchestra.db for the G2 driver (run-g2.mjs). They select only what the driver
// needs: a real run has many large agent events, so reading every event of the task on each poll is too slow.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Opens the DB read-only and waits up to 5 s for a lock held by the core instead of failing at once. */
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Highest event seq of the task (0 when there is none yet, or no DB yet).
 *
 * @param {string} dbPath
 * @param {string} taskId
 */
export function lastEventSeq(dbPath, taskId) {
  if (!existsSync(dbPath)) return 0;
  return withDb(dbPath, (db) => {
    const row = db.prepare('SELECT MAX(seq) AS seq FROM events WHERE task_id = ?').get(taskId);
    return Number(row?.seq ?? 0);
  });
}

/**
 * `subtask.state_changed` events of the task after `sinceSeq`, oldest first, in the row shape `retryAccepted` reads.
 *
 * @param {string} dbPath
 * @param {string} taskId
 * @param {number} sinceSeq
 * @returns {Array<{ seq: number; type: string; payload_json: string }>}
 */
export function subtaskEventsSince(dbPath, taskId, sinceSeq) {
  if (!existsSync(dbPath)) return [];
  return withDb(dbPath, (db) =>
    db
      .prepare(
        "SELECT seq, type, payload_json FROM events WHERE task_id = ? AND type = 'subtask.state_changed' AND seq > ? ORDER BY seq",
      )
      .all(taskId, sinceSeq),
  );
}

/**
 * `task.state_changed` events of the task after `sinceSeq`, oldest first (`pendingPause` / `resumeAccepted` rows).
 *
 * @param {string} dbPath
 * @param {string} taskId
 * @param {number} sinceSeq
 * @returns {Array<{ seq: number; type: string; payload_json: string }>}
 */
export function taskStateEventsSince(dbPath, taskId, sinceSeq) {
  if (!existsSync(dbPath)) return [];
  return withDb(dbPath, (db) =>
    db
      .prepare(
        "SELECT seq, type, payload_json FROM events WHERE task_id = ? AND type = 'task.state_changed' AND seq > ? ORDER BY seq",
      )
      .all(taskId, sinceSeq),
  );
}
