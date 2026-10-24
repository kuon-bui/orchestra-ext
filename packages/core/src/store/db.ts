import { DatabaseSync } from 'node:sqlite';

export type Db = {
  readonly sqlite: DatabaseSync;
  /** Runs `fn` in BEGIN IMMEDIATE / COMMIT, rolling back if it throws. Nesting is refused. */
  transaction<T>(fn: () => T): T;
  close(): void;
};

export function openDb(file: string): Db {
  const sqlite = new DatabaseSync(file);
  // journal_mode returns a row, so it goes through exec only for its side effect.
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec('PRAGMA busy_timeout = 5000');

  let inTransaction = false;

  function transaction<T>(fn: () => T): T {
    if (inTransaction) {
      throw new Error('nested transactions are not supported');
    }
    sqlite.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    try {
      const result = fn();
      if (isThenable(result)) {
        // The commit would land before the async work finishes.
        throw new TypeError('transaction callback must be synchronous');
      }
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      sqlite.exec('ROLLBACK');
      throw err;
    } finally {
      inTransaction = false;
    }
  }

  return { sqlite, transaction, close: () => sqlite.close() };
}

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}
