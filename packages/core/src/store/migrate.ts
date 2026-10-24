import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';

const DEFAULT_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
const FILE_PATTERN = /^(\d+)_.+\.sql$/;

type Migration = { version: number; file: string };

function listMigrations(dir: string): Migration[] {
  const migrations: Migration[] = [];
  for (const name of readdirSync(dir)) {
    const match = FILE_PATTERN.exec(name);
    if (match) migrations.push({ version: Number(match[1]), file: path.join(dir, name) });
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

export function currentVersion(db: Db): number {
  const row = db.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

/** Applies every migration above `PRAGMA user_version`, each in its own transaction. Returns the new version. */
export function migrate(db: Db, dir: string = DEFAULT_DIR): number {
  const applied = currentVersion(db);
  for (const m of listMigrations(dir)) {
    if (m.version <= applied) continue;
    const sql = readFileSync(m.file, 'utf8');
    db.transaction(() => {
      db.sqlite.exec(sql);
      // PRAGMA takes no bound parameters; the version is a number we parsed ourselves.
      db.sqlite.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  return currentVersion(db);
}
