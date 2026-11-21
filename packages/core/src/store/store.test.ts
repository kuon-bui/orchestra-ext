import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PlanRecord, RunRecord } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../util/ids.ts';
import { openDb } from './db.ts';
import { currentVersion, migrate, readMigrations } from './migrate.ts';
import { openStore, type Store, type SubtaskRow, type TaskRow } from './index.ts';

let tmp: string;
let savedHome: string | undefined;
let store: Store | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-store-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
});

afterEach(() => {
  store?.close();
  store = undefined;
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

function open(): Store {
  const repo = path.join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });
  store = openStore(repo);
  return store;
}

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: newId(),
    title: 't',
    description: 'd',
    state: 'draft',
    mode: 'auto',
    baseCommit: 'abc123',
    integrationBranch: 'orchestra/x',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe('migrate', () => {
  it('brings an empty database to the latest user_version and is idempotent', () => {
    const db = openDb(path.join(tmp, 'm.db'));
    try {
      expect(currentVersion(db)).toBe(0);
      expect(migrate(db)).toBe(11);
      expect(migrate(db)).toBe(11);
      const tables = db.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name);
      expect(tables).toEqual([
        'events',
        'permission_requests',
        'plans',
        'reviews',
        'runs',
        'subtask_deps',
        'subtasks',
        'tasks',
      ]);
    } finally {
      db.close();
    }
  });

  it('applies only migrations above user_version and rolls a failing one back', () => {
    const dir = path.join(tmp, 'migrations');
    mkdirSync(dir);
    writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE a (x INTEGER);');
    writeFileSync(path.join(dir, '002_b.sql'), 'CREATE TABLE b (x INTEGER); INSERT INTO nope VALUES (1);');
    const db = openDb(path.join(tmp, 'm.db'));
    try {
      expect(() => migrate(db, dir)).toThrow();
      expect(currentVersion(db)).toBe(1);
      const names = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name IN ('a', 'b')").all();
      expect(names.map((r) => r.name)).toEqual(['a']);

      writeFileSync(path.join(dir, '002_b.sql'), 'CREATE TABLE b (x INTEGER);');
      expect(migrate(db, dir)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rejects numbering gaps', () => {
    const dir = path.join(tmp, 'migrations');
    mkdirSync(dir);
    writeFileSync(path.join(dir, '002_b.sql'), 'SELECT 1;');
    const db = openDb(path.join(tmp, 'm.db'));
    try {
      expect(() => migrate(db, dir)).toThrow(/without gaps/);
    } finally {
      db.close();
    }
  });

  it('migrates a version 7 database to the latest version and old rows read back with NULLs', () => {
    const db = openDb(path.join(tmp, 'v7.db'));
    try {
      const all = readMigrations(path.join(import.meta.dirname, 'migrations'));
      for (const m of all.filter((x) => x.version <= 7)) {
        db.transaction(() => {
          db.sqlite.exec(m.sql);
          db.sqlite.exec(`PRAGMA user_version = ${m.version}`);
        });
      }
      expect(currentVersion(db)).toBe(7);

      db.sqlite.exec(
        `INSERT INTO tasks (id, title, description, state, mode, base_commit, integration_branch, created_at, updated_at) VALUES ('t-old', 'Old Task', 'desc', 'draft', 'auto', 'c1', 'b1', 1, 1)`,
      );
      db.sqlite.exec(
        `INSERT INTO runs (id, task_id, kind, agent_id, state, started_at) VALUES ('r-old', 't-old', 'implement', 'mock', 'running', 1)`,
      );
      db.sqlite.exec(
        `INSERT INTO permission_requests (id, run_id, tool, detail_json, created_at) VALUES ('p-old', 'r-old', 'term', '{}', 1)`,
      );

      expect(migrate(db)).toBe(11);
      expect(currentVersion(db)).toBe(11);

      const taskRow = db.sqlite
        .prepare('SELECT created_by_kind, created_by_name FROM tasks WHERE id = ?')
        .get('t-old') as Record<string, unknown>;
      expect(taskRow.created_by_kind).toBeNull();
      expect(taskRow.created_by_name).toBeNull();

      const permRow = db.sqlite
        .prepare('SELECT decided_by_kind, decided_by_name FROM permission_requests WHERE id = ?')
        .get('p-old') as Record<string, unknown>;
      expect(permRow.decided_by_kind).toBeNull();
      expect(permRow.decided_by_name).toBeNull();
    } finally {
      db.close();
    }
  });

  it('migration 009 adds nullable columns to existing plans (P3.3)', () => {
    const db = openDb(path.join(tmp, 'v8.db'));
    try {
      const all = readMigrations(path.join(import.meta.dirname, 'migrations'));
      for (const m of all.filter((x) => x.version <= 8)) {
        db.transaction(() => {
          db.sqlite.exec(m.sql);
          db.sqlite.exec(`PRAGMA user_version = ${m.version}`);
        });
      }
      db.sqlite.exec(
        `INSERT INTO tasks (id, title, description, state, mode, base_commit, integration_branch, created_at, updated_at) VALUES ('t-old', 'Old Task', 'desc', 'running', 'auto', 'c1', 'b1', 1, 1)`,
      );
      db.sqlite.exec(
        `INSERT INTO plans (id, task_id, version, author_agent, body_json, status, created_at) VALUES ('p-old', 't-old', 1, 'planner', '{}', 'approved', 1)`,
      );

      expect(migrate(db)).toBe(11);

      const planRow = db.sqlite
        .prepare('SELECT approved_by_kind, approved_by_name FROM plans WHERE id = ?')
        .get('p-old') as Record<string, unknown>;
      expect(planRow.approved_by_kind).toBeNull();
      expect(planRow.approved_by_name).toBeNull();
    } finally {
      db.close();
    }
  });

  it('handles concurrent migrations idempotently without failing', () => {
    const dbFile = path.join(tmp, 'concurrent.db');
    const db1 = openDb(dbFile);
    const db2 = openDb(dbFile);
    try {
      const v1 = migrate(db1);
      const v2 = migrate(db2);
      expect(v1).toBe(11);
      expect(v2).toBe(11);
      expect(currentVersion(db1)).toBe(11);
      expect(currentVersion(db2)).toBe(11);
    } finally {
      db1.close();
      db2.close();
    }
  });
});

describe('readMigrations', () => {
  it('returns the sql of each NNN_*.sql file in version order and ignores other files', () => {
    const dir = path.join(tmp, 'migrations');
    mkdirSync(dir);
    writeFileSync(path.join(dir, '002_b.sql'), 'SELECT 2;');
    writeFileSync(path.join(dir, '001_a.sql'), 'SELECT 1;');
    writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    expect(readMigrations(dir)).toEqual([
      { version: 1, sql: 'SELECT 1;' },
      { version: 2, sql: 'SELECT 2;' },
    ]);
  });

  it('is what the built-in migrations amount to (the single executable embeds exactly this list)', () => {
    const builtin = readMigrations(path.join(import.meta.dirname, 'migrations'));
    expect(builtin.length).toBeGreaterThan(0);
    expect(builtin[0]?.sql).toContain('CREATE TABLE');
    expect(builtin.map((m) => m.version)).toContain(7);
  });
});

describe('migrate with embedded migrations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses __ORCHESTRA_MIGRATIONS__ instead of the migrations directory when it is defined', () => {
    vi.stubGlobal('__ORCHESTRA_MIGRATIONS__', [{ version: 1, sql: 'CREATE TABLE embedded (x INTEGER);' }]);
    const db = openDb(path.join(tmp, 'm.db'));
    try {
      expect(migrate(db)).toBe(1);
      const names = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'embedded'").all();
      expect(names).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('openDb', () => {
  it('sets WAL, foreign keys and busy timeout', () => {
    const s = open();
    const pragma = (name: string) => Object.values(s.db.sqlite.prepare(`PRAGMA ${name}`).get()!)[0];
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('foreign_keys')).toBe(1);
    expect(pragma('busy_timeout')).toBe(5000);
  });

  it('refuses nested transactions and stays usable afterwards', () => {
    const s = open();
    expect(() => s.db.transaction(() => s.db.transaction(() => 1))).toThrow(/nested/);
    expect(s.db.transaction(() => 42)).toBe(42);
  });

  it('refuses an async callback and rolls back', () => {
    const s = open();
    const t = task();
    expect(() =>
      s.db.transaction((() => {
        s.tasks.insert(t);
        return Promise.resolve();
      }) as () => void),
    ).toThrow(/synchronous/);
    expect(s.tasks.get(t.id)).toBeUndefined();
  });
});

describe('transactions with events', () => {
  it('rolls back both the state update and the event append when the callback throws', () => {
    const s = open();
    const t = task();
    s.tasks.insert(t);
    const before = s.events.lastSeq();

    expect(() =>
      s.db.transaction(() => {
        s.tasks.update(t.id, { state: 'planning', updatedAt: 2 });
        s.events.append({ taskId: t.id, type: 'task.state_changed', ts: 2, payload: { to: 'planning' } });
        throw new Error('boom');
      }),
    ).toThrow('boom');

    expect(s.tasks.get(t.id)?.state).toBe('draft');
    expect(s.events.since(0)).toEqual([]);
    expect(s.events.lastSeq()).toBe(before);
  });

  it('commits state and event together', () => {
    const s = open();
    const t = task();
    s.tasks.insert(t);
    s.db.transaction(() => {
      s.tasks.update(t.id, { state: 'planning', updatedAt: 2 });
      s.events.append({ taskId: t.id, type: 'task.state_changed', ts: 2, payload: { to: 'planning' } });
    });
    expect(s.tasks.get(t.id)?.state).toBe('planning');
    expect(s.events.since(0)).toHaveLength(1);
  });
});

describe('EventStore', () => {
  it('append returns the stored event with its seq; payload and runId round-trip', () => {
    const s = open();
    const e = s.events.append({
      taskId: 'T1',
      runId: 'R1',
      type: 'run.started',
      ts: 5,
      payload: { a: [1, 2] },
    });
    expect(e).toEqual({
      seq: 1,
      taskId: 'T1',
      runId: 'R1',
      type: 'run.started',
      ts: 5,
      payload: { a: [1, 2] },
    });
    expect(s.events.since(0)).toEqual([e]);
  });

  it('since returns events strictly after seq, filtered by task, honouring limit', () => {
    const s = open();
    const a1 = s.events.append({ taskId: 'A', type: 'task.created', ts: 1, payload: {} });
    const b1 = s.events.append({ taskId: 'B', type: 'task.created', ts: 2, payload: {} });
    const a2 = s.events.append({ taskId: 'A', type: 'task.state_changed', ts: 3, payload: {} });
    const a3 = s.events.append({ taskId: 'A', type: 'task.state_changed', ts: 4, payload: {} });

    expect(s.events.since(0).map((e) => e.seq)).toEqual([a1.seq, b1.seq, a2.seq, a3.seq]);
    expect(s.events.since(a1.seq).map((e) => e.seq)).toEqual([b1.seq, a2.seq, a3.seq]);
    expect(s.events.since(a1.seq, 'A').map((e) => e.seq)).toEqual([a2.seq, a3.seq]);
    expect(s.events.since(0, 'B')).toEqual([b1]);
    expect(s.events.since(0, 'A', 2).map((e) => e.seq)).toEqual([a1.seq, a2.seq]);
    expect(s.events.since(a3.seq)).toEqual([]);
    expect(s.events.lastSeq()).toBe(a3.seq);
  });

  it('a task-scoped since reads through idx_events_task instead of scanning the log', () => {
    const s = open();
    s.events.append({ taskId: 'A', type: 'task.created', ts: 1, payload: {} });
    const prepare = vi.spyOn(s.db.sqlite, 'prepare');
    s.events.since(0, 'A', 10);
    const sql = prepare.mock.calls.at(-1)?.[0];
    prepare.mockRestore();
    expect(sql).toBeDefined();
    const plan = s.db.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all('A', 0, 10)
      .map((r) => String((r as { detail: string }).detail));
    expect(plan.join('\n')).toContain('idx_events_task');
  });

  it('keeps global events (no task) as taskId null and out of per-task replays', () => {
    const s = open();
    const g = s.events.append({
      taskId: null,
      type: 'agent.health_changed',
      ts: 1,
      payload: { agentId: 'x' },
    });
    expect(g.taskId).toBeNull();
    expect(s.events.since(0)[0]?.taskId).toBeNull();
    expect(s.events.since(0, 'A')).toEqual([]);
  });

  it('lastSeq is 0 for an empty log', () => {
    expect(open().events.lastSeq()).toBe(0);
  });
});

describe('repos', () => {
  function seed(s: Store) {
    const t = task({ scope: ['src'], budget: { maxUsd: 5 }, clientRequestId: 'req-1' });
    s.tasks.insert(t);
    const plan: PlanRecord = {
      id: newId(),
      taskId: t.id,
      version: 1,
      authorAgent: 'claude',
      body: { summary: 's', subtasks: [] },
      status: 'proposed',
      createdAt: 1,
    };
    s.plans.insert(plan);
    const sub = (key: string): SubtaskRow => ({
      id: newId(),
      taskId: t.id,
      planId: plan.id,
      key,
      title: key,
      spec: { description: 'do', paths: ['a'], acceptance: ['ok'] },
      state: 'pending',
      reviewRound: 0,
    });
    const s1 = sub('S1');
    const s2 = sub('S2');
    s.subtasks.insert(s1);
    s.subtasks.insert(s2);
    s.subtasks.addDependency(s2.id, s1.id);
    return { t, plan, s1, s2 };
  }

  it('round-trips tasks including JSON columns and the client request id', () => {
    const s = open();
    const { t } = seed(s);
    expect(s.tasks.get(t.id)).toEqual(t);
    expect(s.tasks.getByClientRequestId('req-1')?.id).toBe(t.id);
    expect(s.tasks.getByClientRequestId('nope')).toBeUndefined();
    expect(s.tasks.list({ state: 'draft' })).toHaveLength(1);
    expect(s.tasks.list({ state: 'running' })).toEqual([]);
  });

  it('round-trips the planner agent of a task', () => {
    const s = open();
    const t = task({ plannerAgent: 'codex' });
    s.tasks.insert(t);
    expect(s.tasks.get(t.id)).toEqual(t);
  });

  it('enforces a unique client_request_id but allows many tasks without one', () => {
    const s = open();
    seed(s);
    s.tasks.insert(task());
    s.tasks.insert(task());
    expect(() => s.tasks.insert(task({ clientRequestId: 'req-1' }))).toThrow();
  });

  it('update writes only the given fields and null clears a column', () => {
    const s = open();
    const { t } = seed(s);
    const updated = s.tasks.update(t.id, { state: 'planning', scope: null });
    expect(updated?.state).toBe('planning');
    expect(updated?.scope).toBeUndefined();
    expect(updated?.budget).toEqual({ maxUsd: 5 });
    expect(s.tasks.update('missing', { state: 'running' })).toBeUndefined();
  });

  it('loads subtasks with dependencies and lists plans/subtasks by task', () => {
    const s = open();
    const { t, plan, s1, s2 } = seed(s);
    expect(s.subtasks.get(s2.id)).toEqual({ ...s2, dependsOn: [s1.id] });
    expect(s.subtasks.listByTask(t.id).map((x) => x.key)).toEqual(['S1', 'S2']);
    expect(s.plans.listByTask(t.id)).toEqual([plan]);
    expect(s.plans.update(plan.id, { status: 'approved' })?.status).toBe('approved');
    expect(s.subtasks.update(s1.id, { state: 'ready', reviewRound: 1, branch: 'b' })).toMatchObject({
      state: 'ready',
      reviewRound: 1,
      branch: 'b',
    });
    const report = { status: 'done' as const, summary: 'did it', changedFiles: ['a.ts'] };
    expect(s.subtasks.update(s1.id, { report })?.report).toEqual(report);
    expect(s.subtasks.update(s1.id, { report: null })?.report).toBeUndefined();
  });

  it('stores runs (with pid), reviews and permission requests, listed by task', () => {
    const s = open();
    const { t, s1 } = seed(s);
    const run: RunRecord & { pid?: number } = {
      id: newId(),
      taskId: t.id,
      subtaskId: s1.id,
      kind: 'review',
      agentId: 'codex',
      state: 'queued',
      pid: 4242,
      costUsd: 0.5,
    };
    s.runs.insert(run);
    expect(s.runs.get(run.id)).toEqual(run);
    expect(s.runs.update(run.id, { state: 'running', startedAt: 9 })).toMatchObject({
      state: 'running',
      pid: 4242,
    });
    expect(s.runs.listByTask(t.id)).toHaveLength(1);

    const review = {
      id: newId(),
      subtaskId: s1.id,
      runId: run.id,
      round: 1,
      verdict: 'approve' as const,
      body: { verdict: 'approve' as const, summary: 'ok', issues: [], acceptanceCheck: [] },
    };
    s.reviews.insert(review);
    expect(s.reviews.get(review.id)).toEqual(review);
    expect(s.reviews.listByTask(t.id)).toEqual([review]);

    const perm = { id: newId(), runId: run.id, tool: 'bash', detail: { cmd: 'ls' }, createdAt: 3 };
    s.permissions.insert(perm);
    expect(s.permissions.get(perm.id)).toEqual(perm);
    const decided = s.permissions.update(perm.id, {
      decision: 'allow_once',
      decidedBy: 'user',
      decidedAt: 4,
    });
    expect(decided).toMatchObject({ decision: 'allow_once', decidedBy: 'user', decidedAt: 4 });
    expect(s.permissions.listByTask(t.id)).toHaveLength(1);
  });

  it('runs round-trip model, modelRequested, modelSource', () => {
    const s = open();
    const { t, s1 } = seed(s);
    const run: RunRecord = {
      id: newId(),
      taskId: t.id,
      subtaskId: s1.id,
      kind: 'implement',
      agentId: '9router',
      state: 'queued',
      model: 'ds/deepseek-v4-flash',
      modelRequested: 'ds/deepseek-v4-flash',
      modelSource: 'auto',
    };
    s.runs.insert(run);
    expect(s.runs.get(run.id)).toEqual(run);
  });

  it('tasks round-trip models', () => {
    const s = open();
    const t = task({
      models: {
        plan: { agent: '9router', model: 'cx/gpt-6-luna' },
        implement: { model: 'ds/deepseek-v4-flash' },
      },
    });
    s.tasks.insert(t);
    expect(s.tasks.get(t.id)).toEqual(t);
  });

  it('enforces foreign keys', () => {
    const s = open();
    expect(() =>
      s.plans.insert({
        id: newId(),
        taskId: 'missing',
        version: 1,
        authorAgent: 'a',
        body: { summary: '', subtasks: [] },
        status: 'proposed',
        createdAt: 1,
      }),
    ).toThrow();
  });
});

describe('openStore', () => {
  it('puts the database under ORCHESTRA_HOME and reopens with the same data', () => {
    const s = open();
    const t = task();
    s.tasks.insert(t);
    s.close();
    store = undefined;
    const again = open();
    expect(again.tasks.get(t.id)?.id).toBe(t.id);
    expect(currentVersion(again.db)).toBe(11);
  });
});
