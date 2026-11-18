import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { evaluateG2 } from '../helpers/g2-checklist.ts';

function createMockDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, state TEXT NOT NULL,
      mode TEXT NOT NULL, base_commit TEXT NOT NULL, integration_branch TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, integration_json TEXT,
      created_by_kind TEXT, created_by_name TEXT
    );
    CREATE TABLE plans (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL, author_agent TEXT NOT NULL,
      body_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, plan_id TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
      spec_json TEXT NOT NULL, state TEXT NOT NULL, assigned_agent TEXT, branch TEXT,
      review_round INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, subtask_id TEXT, kind TEXT NOT NULL, agent_id TEXT NOT NULL,
      state TEXT NOT NULL, started_at INTEGER, ended_at INTEGER, model TEXT
    );
    CREATE TABLE reviews (
      id TEXT PRIMARY KEY, subtask_id TEXT NOT NULL, run_id TEXT NOT NULL, round INTEGER NOT NULL,
      verdict TEXT NOT NULL, body_json TEXT NOT NULL
    );
    CREATE TABLE permission_requests (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, detail_json TEXT NOT NULL,
      decision TEXT, decided_by TEXT, decided_by_kind TEXT, decided_by_name TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id TEXT, type TEXT NOT NULL,
      payload_json TEXT NOT NULL, ts INTEGER NOT NULL
    );
  `);
  return db;
}

function seedPassingG2Task(
  db: DatabaseSync,
  id = 'task-1',
  ideName = 'Antigravity IDE',
): void {
  db.exec(`
    INSERT INTO tasks VALUES
      ('${id}', 't', 'd', 'completed', 'auto', 'base', 'orchestra/${id}', 1000, 2000, null, 'ide', '${ideName}');
    INSERT INTO plans VALUES
      ('${id}-plan', '${id}', 1, 'claude', '{}', 'approved', 1100);
    INSERT INTO subtasks VALUES
      ('${id}-s1', '${id}', '${id}-plan', 'S1', 'S1', '{}', 'merged', 'claude', null, 1),
      ('${id}-s2', '${id}', '${id}-plan', 'S2', 'S2', '{}', 'merged', '9router', null, 0);
    INSERT INTO runs VALUES
      ('${id}-impl-1', '${id}', '${id}-s1', 'implement', 'claude', 'succeeded', 1200, 1600, 'claude-3-5-sonnet'),
      ('${id}-impl-2', '${id}', '${id}-s2', 'implement', '9router', 'succeeded', 1300, 1700, 'ds/deepseek-v4-flash'),
      ('${id}-rev-1', '${id}', '${id}-s1', 'review', '9router', 'succeeded', 1650, 1700, 'ds/deepseek-v4-flash'),
      ('${id}-fix-1', '${id}', '${id}-s1', 'fix', 'claude', 'succeeded', 1710, 1800, 'claude-3-5-sonnet');
    INSERT INTO reviews VALUES
      ('${id}-review-1', '${id}-s1', '${id}-rev-1', 0, 'request_changes', '{}');
    INSERT INTO permission_requests VALUES
      ('${id}-perm-1', '${id}-impl-2', 'terminal', '{"command":"npm test"}', 'allow_once', 'user', 'ide', '${ideName}', 1350);
    INSERT INTO events (task_id, type, payload_json, ts) VALUES
      ('${id}', 'integration.result', '{"scope":"attempt","ok":true,"attempt":1}', 1850),
      ('${id}', 'task.state_changed', '{"from":"awaiting_user_review","to":"completed","reason":"review approved (keep_branch)","decidedBy":{"clientKind":"ide","clientName":"${ideName}"}}', 1900);
  `);
}

const cleanGit = (taskId = 'task-1') => ({
  git: (args: string[]) => {
    if (args[0] === 'status') return '';
    if (args[0] === 'branch') return `  orchestra/${taskId}\n  orchestra/${taskId}-S1\n  orchestra/${taskId}-S2`;
    return '';
  },
});

const defaultDiffEvidence = {
  tabTitle: 'orchestra-git: src/search.ts',
  screenshot: 'screenshots/diff.png',
};

describe('evaluateG2', () => {
  it('a DB where everything comes from ide passes all required criteria', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(true);
    expect(res.required.every((c) => c.ok)).toBe(true);
  });

  it('created_by_kind="cli" fails created_from_ide', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    db.exec(`UPDATE tasks SET created_by_kind = 'cli' WHERE id = 'task-1'`);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'created_from_ide');
    expect(c?.ok).toBe(false);
  });

  it('permission decided by user from cli only fails permission_by_user_in_ide', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    db.exec(`UPDATE permission_requests SET decided_by_kind = 'cli', decided_by_name = 'cli'`);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'permission_by_user_in_ide');
    expect(c?.ok).toBe(false);
  });

  it('no 9router user-decided permission fails permission_by_user_in_ide', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    // Change run of perm-1 to claude
    db.exec(`UPDATE permission_requests SET run_id = 'task-1-impl-1'`);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'permission_by_user_in_ide');
    expect(c?.ok).toBe(false);
  });

  it('any decided_by="timeout" fails permission_by_user_in_ide', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    db.exec(`INSERT INTO permission_requests VALUES
      ('task-1-perm-2', 'task-1-impl-2', 'terminal', '{}', 'reject', 'timeout', null, null, 1400)`);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'permission_by_user_in_ide');
    expect(c?.ok).toBe(false);
  });

  it('a skipped subtask fails no_skip', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    db.exec(`UPDATE subtasks SET state = 'skipped' WHERE id = 'task-1-s2'`);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'no_skip');
    expect(c?.ok).toBe(false);
  });

  it('a retry (two implement runs on one subtask after failed state) passes no_skip and lists in retries', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    db.exec(`
      INSERT INTO runs VALUES
        ('task-1-impl-1-failed', 'task-1', 'task-1-s1', 'implement', 'claude', 'failed', 1150, 1190, 'claude-3-5-sonnet');
    `);
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
    });
    expect(res.pass).toBe(true);
    const noSkip = res.required.find((x) => x.id === 'no_skip');
    expect(noSkip?.ok).toBe(true);
    const retries = res.advisory.find((x) => x.id === 'retries');
    expect(retries?.ok).toBe(true);
    expect(retries?.detail).toContain('1 subtask retried');
  });

  it('missing diff evidence fails diff_opened', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    const res = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: undefined,
    });
    expect(res.pass).toBe(false);
    const c = res.required.find((x) => x.id === 'diff_opened');
    expect(c?.ok).toBe(false);
  });

  it('counts budget pauses resumed from the board in an advisory line, without touching the 8 required checks', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    const opts = { ideName: 'Antigravity IDE', gitRunner: cleanGit('task-1'), diffEvidence: defaultDiffEvidence, strict: true };

    const none = evaluateG2(db, opts);
    expect(none.required).toHaveLength(8);
    expect(none.advisory.find((x) => x.id === 'budget_resumes')).toMatchObject({
      label: 'Budget pauses resumed from IDE',
      ok: true,
      detail: 'No budget pauses',
    });

    db.exec(`
      INSERT INTO events (task_id, type, payload_json, ts) VALUES
        ('task-1', 'task.state_changed', '{"from":"running","to":"paused","pausedFrom":"running","reason":"budget_exceeded: usd","metric":"usd","current":0.02,"limit":0.015}', 1400),
        ('task-1', 'task.state_changed', '{"from":"paused","to":"running","reason":"user resume","budget":{"maxUsd":1.015}}', 1410),
        ('task-1', 'task.state_changed', '{"from":"running","to":"paused","pausedFrom":"running","reason":"user pause"}', 1420),
        ('task-1', 'task.state_changed', '{"from":"paused","to":"running","reason":"user resume"}', 1430),
        ('task-1', 'task.state_changed', '{"from":"integrating","to":"paused","pausedFrom":"integrating","reason":"budget_exceeded: tokens","metric":"tokens","current":12000,"limit":10000}', 1440),
        ('task-1', 'task.state_changed', '{"from":"paused","to":"integrating","reason":"user resume","budget":{"maxTokens":22000}}', 1450);
    `);
    const resumed = evaluateG2(db, opts);
    expect(resumed.pass).toBe(true);
    expect(resumed.required.map((c) => c.ok)).toEqual(none.required.map((c) => c.ok));
    const line = resumed.advisory.find((x) => x.id === 'budget_resumes');
    expect(line?.ok).toBe(true);
    expect(line?.detail).toBe('2 budget pauses, 2 resumed (usd 0.02 of 0.015 -> 1.015; tokens 12000 of 10000 -> 22000)');

    db.exec(`
      INSERT INTO events (task_id, type, payload_json, ts) VALUES
        ('task-1', 'task.state_changed', '{"from":"running","to":"paused","pausedFrom":"running","reason":"budget_exceeded: usd","metric":"usd","current":1.1,"limit":1.015}', 1460);
    `);
    const pending = evaluateG2(db, opts);
    expect(pending.pass).toBe(true);
    expect(pending.advisory.find((x) => x.id === 'budget_resumes')).toMatchObject({
      ok: false,
      detail: '3 budget pauses, 2 resumed (usd 0.02 of 0.015 -> 1.015; tokens 12000 of 10000 -> 22000)',
    });
  });

  it('--strict turns a missing review->fix loop into a failure', () => {
    const db = createMockDb();
    seedPassingG2Task(db, 'task-1', 'Antigravity IDE');
    // Remove the fix run and change review to approve
    db.exec(`DELETE FROM runs WHERE kind = 'fix'`);
    db.exec(`UPDATE reviews SET verdict = 'approve'`);

    const relaxed = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
      strict: false,
    });
    expect(relaxed.pass).toBe(true);

    const strict = evaluateG2(db, {
      ideName: 'Antigravity IDE',
      gitRunner: cleanGit('task-1'),
      diffEvidence: defaultDiffEvidence,
      strict: true,
    });
    expect(strict.pass).toBe(false);
  });
});
