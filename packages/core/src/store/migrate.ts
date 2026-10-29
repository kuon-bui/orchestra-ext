import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';

const FILE_PATTERN = /^(\d+)_.+\.sql$/;

export type Migration = { version: number; sql: string };

/**
 * The single executable has no migrations directory next to it, so `scripts/build-sea.mjs` replaces this
 * identifier with the migrations read by `readMigrations`. It is undeclared in development and tests.
 */
declare const __ORCHESTRA_MIGRATIONS__: Migration[] | undefined;

/** Reads the `NNN_*.sql` files of `dir`, sorted, and checks that they are numbered 1..n without gaps. */
export function readMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const name of readdirSync(dir)) {
    const match = FILE_PATTERN.exec(name);
    if (match) {
      migrations.push({ version: Number(match[1]), sql: readFileSync(path.join(dir, name), 'utf8') });
    }
  }
  migrations.sort((a, b) => a.version - b.version);
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new Error(
        `migrations must be numbered 1..n without gaps or duplicates (found ${m.version} at position ${i + 1})`,
      );
    }
  });
  return migrations;
}

function defaultMigrations(): Migration[] {
  if (typeof __ORCHESTRA_MIGRATIONS__ !== 'undefined') return __ORCHESTRA_MIGRATIONS__;
  return readMigrations(fileURLToPath(new URL('./migrations/', import.meta.url)));
}

export function currentVersion(db: Db): number {
  const row = db.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

/** Applies every migration above `PRAGMA user_version`, each in its own transaction. Returns the new version. */
export function migrate(db: Db, dir?: string): number {
  const migrations = dir === undefined ? defaultMigrations() : readMigrations(dir);
  for (const m of migrations) {
    db.transaction(() => {
      const current = currentVersion(db);
      if (m.version <= current) return;
      db.sqlite.exec(m.sql);
      // PRAGMA takes no bound parameters; the version is a number we parsed ourselves.
      db.sqlite.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  return currentVersion(db);
}
