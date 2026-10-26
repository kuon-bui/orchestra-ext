import path from 'node:path';
import { repoDataDir } from '../util/paths.ts';
import { openDb, type Db } from './db.ts';
import { createEventStore, type EventStore } from './event-store.ts';
import { migrate } from './migrate.ts';
import { createRepos, type Repos } from './repos.ts';

export type Store = Repos & {
  db: Db;
  events: EventStore;
  close(): void;
};

export function openStore(repoPath: string): Store {
  const db = openDb(path.join(repoDataDir(repoPath), 'orchestra.db'));
  try {
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return { db, events: createEventStore(db), ...createRepos(db), close: () => db.close() };
}

export type { Db } from './db.ts';
export type { EventStore } from './event-store.ts';
export type * from './repos.ts';
export { createEventPublisher } from './event-publisher.ts';
export type { EventPublisher, NewEvent } from './event-publisher.ts';
