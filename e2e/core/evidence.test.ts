import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, repoHash } from '@orchestra/core';
import { evaluateChecklist } from '../helpers/checklist.ts';
import { startCoreHarness } from '../helpers/core-harness.ts';
import { buildRepoConfig, taskModelArgs } from '../helpers/g1-task.ts';
import { makeSampleRepo } from '../helpers/make-sample-repo.ts';

function createMockDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, state TEXT NOT NULL,
      mode TEXT NOT NULL, base_commit TEXT NOT NULL, integration_branch TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, integration_json TEXT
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
      state TEXT NOT NULL, started_at INTEGER, ended_at INTEGER
    );
    CREATE TABLE reviews (
      id TEXT PRIMARY KEY, subtask_id TEXT NOT NULL, run_id TEXT NOT NULL, round INTEGER NOT NULL,
      verdict TEXT NOT NULL, body_json TEXT NOT NULL
    );
    CREATE TABLE permission_requests (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, detail_json TEXT NOT NULL,
      decision TEXT, decided_by TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id TEXT, type TEXT NOT NULL,
      payload_json TEXT NOT NULL, ts INTEGER NOT NULL
    );
  `);
  return db;
}

/** A task that meets every criterion with claude + 9router. */
function seedPassingTask(db: DatabaseSync, id = 'task-1', createdAt = 1000): void {
  db.exec(`
    INSERT INTO tasks VALUES ('${id}', 't', 'd', 'completed', 'auto', 'base', 'orchestra/${id}', ${createdAt}, 2000, null);
    INSERT INTO plans VALUES ('${id}-plan', '${id}', 1, 'claude', '{}', 'approved', 1100);
    INSERT INTO subtasks VALUES ('${id}-s1', '${id}', '${id}-plan', 'S1', 'S1', '{}', 'merged', 'claude', null, 1);
    INSERT INTO subtasks VALUES ('${id}-s2', '${id}', '${id}-plan', 'S2', 'S2', '{}', 'merged', '9router', null, 0);
    INSERT INTO runs VALUES ('${id}-impl-1', '${id}', '${id}-s1', 'implement', 'claude', 'succeeded', 1200, 1600);
    INSERT INTO runs VALUES ('${id}-impl-2', '${id}', '${id}-s2', 'implement', '9router', 'succeeded', 1300, 1700);
    INSERT INTO runs VALUES ('${id}-rev-1', '${id}', '${id}-s1', 'review', '9router', 'succeeded', 1650, 1700);
    INSERT INTO reviews VALUES ('${id}-review-1', '${id}-s1', '${id}-rev-1', 0, 'request_changes', '{}');
    INSERT INTO runs VALUES ('${id}-fix-1', '${id}', '${id}-s1', 'fix', 'claude', 'succeeded', 1710, 1800);
    INSERT INTO permission_requests VALUES
      ('${id}-perm-1', '${id}-impl-2', 'Edit src/divide.js', '{}', 'allow_once', 'policy', 1350);
    INSERT INTO events (task_id, type, payload_json, ts) VALUES
      ('${id}', 'integration.result', '{"scope":"attempt","ok":true,"attempt":1}', 1850),
      ('${id}', 'task.state_changed', '{"from":"awaiting_user_review","to":"completed","reason":"review approved (keep_branch)"}', 1900);
  `);
}

const cleanGit = (taskId = 'task-1') => ({
  git: (args: string[]) => {
    if (args[0] === 'status') return '';
    if (args[0] === 'branch') return `  orchestra/${taskId}\n  orchestra/${taskId}-S1\n  orchestra/${taskId}-S2`;
    return '';
  },
});

const crit = (result: ReturnType<typeof evaluateChecklist>, id: string) =>
  result.criteria.find((c) => c.id === id)?.ok;

describe('evaluateChecklist', () => {
  it('meets all 9 criteria for a claude + 9router task', () => {
    const db = createMockDb();
    seedPassingTask(db);
    const result = evaluateChecklist(db, cleanGit());
    expect(result.criteria).toHaveLength(9);
    expect(result.criteria.filter((c) => !c.ok)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.taskId).toBe('task-1');
  });

  it('fails every criterion on an empty database and a dirty tree', () => {
    const db = createMockDb();
    const result = evaluateChecklist(db, { git: (args) => (args[0] === 'status' ? ' M src/math.js' : '') });
    expect(result.ok).toBe(false);
    expect(result.criteria.every((c) => !c.ok)).toBe(true);
  });

  it('does not count keep_branch from a completed state alone', () => {
    const db = createMockDb();
    seedPassingTask(db);
    db.exec(`DELETE FROM events WHERE type = 'task.state_changed'`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'keep_branch')).toBe(false);
  });

  it('needs the fix run after the request_changes review of the same subtask', () => {
    const db = createMockDb();
    seedPassingTask(db);
    db.exec(`UPDATE runs SET subtask_id = 'task-1-s2' WHERE id = 'task-1-fix-1'`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'review_fix_loop')).toBe(false);
    db.exec(`UPDATE runs SET subtask_id = 'task-1-s1', started_at = 1500 WHERE id = 'task-1-fix-1'`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'review_fix_loop')).toBe(false);
  });

  it('fails verify when a subtask was skipped', () => {
    const db = createMockDb();
    seedPassingTask(db);
    db.exec(`UPDATE subtasks SET state = 'skipped' WHERE id = 'task-1-s2'`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'verify_passed')).toBe(false);
  });

  it('needs permission requests of the second agent and none that timed out', () => {
    const db = createMockDb();
    seedPassingTask(db);
    db.exec(`INSERT INTO permission_requests VALUES
      ('perm-t', 'task-1-impl-1', 'node --test', '{}', 'reject', 'timeout', 1400)`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'permissions')).toBe(false);
    db.exec(`DELETE FROM permission_requests`);
    expect(crit(evaluateChecklist(db, cleanGit()), 'permissions')).toBe(false);
  });

  it('evaluates only the most recent task unless one is named', () => {
    const db = createMockDb();
    seedPassingTask(db, 'old', 500);
    db.exec(`INSERT INTO tasks VALUES ('new', 't', 'd', 'running', 'auto', 'base', 'orchestra/new', 3000, 3000, null)`);
    const latest = evaluateChecklist(db, cleanGit('old'));
    expect(latest.taskId).toBe('new');
    expect(latest.criteria.filter((c) => c.ok).map((c) => c.id)).toEqual(['git_clean']);
    expect(evaluateChecklist(db, cleanGit('old'), { taskId: 'old' }).ok).toBe(true);
  });

  it('checks the agents given in the options', () => {
    const db = createMockDb();
    seedPassingTask(db);
    const result = evaluateChecklist(db, cleanGit(), { planner: 'mock-claude', agents: ['claude', 'codex'] });
    expect(crit(result, 'planner')).toBe(false);
    expect(crit(result, 'parallel_implement')).toBe(false);
    expect(crit(result, 'permissions')).toBe(false);
  });

  it('evaluates all criteria successfully for 9router-only task', () => {
    const db = createMockDb();
    const id = 'task-9r';
    db.exec(`
      INSERT INTO tasks VALUES ('${id}', 't', 'd', 'completed', 'auto', 'base', 'orchestra/${id}', 1000, 2000, null);
      INSERT INTO plans VALUES ('${id}-plan', '${id}', 1, '9router', '{}', 'approved', 1100);
      INSERT INTO subtasks VALUES ('${id}-s1', '${id}', '${id}-plan', 'S1', 'S1', '{}', 'merged', '9router', null, 1);
      INSERT INTO subtasks VALUES ('${id}-s2', '${id}', '${id}-plan', 'S2', 'S2', '{}', 'merged', '9router', null, 0);
      INSERT INTO runs VALUES ('${id}-impl-1', '${id}', '${id}-s1', 'implement', '9router', 'succeeded', 1200, 1600);
      INSERT INTO runs VALUES ('${id}-impl-2', '${id}', '${id}-s2', 'implement', '9router', 'succeeded', 1300, 1700);
      INSERT INTO runs VALUES ('${id}-rev-1', '${id}', '${id}-s1', 'review', '9router', 'succeeded', 1650, 1700);
      INSERT INTO reviews VALUES ('${id}-review-1', '${id}-s1', '${id}-rev-1', 0, 'request_changes', '{}');
      INSERT INTO runs VALUES ('${id}-fix-1', '${id}', '${id}-s1', 'fix', '9router', 'succeeded', 1710, 1800);
      INSERT INTO permission_requests VALUES
        ('${id}-perm-1', '${id}-impl-2', 'Edit src/divide.js', '{}', 'allow_once', 'policy', 1350);
      INSERT INTO events (task_id, type, payload_json, ts) VALUES
        ('${id}', 'integration.result', '{"scope":"attempt","ok":true,"attempt":1}', 1850),
        ('${id}', 'task.state_changed', '{"from":"awaiting_user_review","to":"completed","reason":"review approved (keep_branch)"}', 1900);
    `);
    const result = evaluateChecklist(db, cleanGit(id), {
      planner: '9router',
      agents: ['9router', '9router'],
    });
    expect(result.criteria).toHaveLength(9);
    expect(result.criteria.filter((c) => !c.ok)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.taskId).toBe(id);
  });

  it('evaluates the review-fix loop of a live mock-agent run', async () => {
    const h = await startCoreHarness({ scenarioCase: 'review-fix' });
    try {
      const detail = await h.createAndDrive({ title: 'review-fix-test' });
      expect(detail.task.state).toBe('completed');

      const dbPath = path.join(h.home, 'repos', repoHash(h.repo.path), 'orchestra.db');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const result = evaluateChecklist(db, h.repo, {
          planner: 'mock-claude',
          agents: ['mock-claude', 'mock-codex'],
        });
        expect(result.taskId).toBe(detail.task.id);
        // The harness writes its config into the repo without committing it and the scenario has no verify
        // commands, so git_clean and the integration criteria are not checked here.
        for (const id of ['planner', 'review_fix_loop', 'keep_branch', 'orchestra_branches']) {
          expect({ id, ok: crit(result, id) }).toEqual({ id, ok: true });
        }
      } finally {
        db.close();
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe('G1 task config', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('keeps its permissions through repo tightening, without warnings', () => {
    const repo = makeSampleRepo();
    const home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g1-home-'));
    dirs.push(home);
    try {
      mkdirSync(path.join(repo.path, '.orchestra'), { recursive: true });
      const config = buildRepoConfig();
      writeFileSync(path.join(repo.path, '.orchestra', 'orchestra.config.json'), JSON.stringify(config));

      const loaded = loadConfig(repo.path, { homeDir: home });
      expect(loaded.warnings.filter((w) => /permission|allowCommands|defaultMode|network/i.test(w))).toEqual([]);
      expect(loaded.config.permissions?.network).toBe('deny');
      expect(loaded.config.permissions?.allowCommands).toContain('npm test');
      expect(loaded.config.roles).toMatchObject({
        planner: 'claude',
        implementers: ['claude', '9router'],
        reviewers: ['claude', '9router'],
      });
    } finally {
      repo.cleanup();
    }
  });

  it('pins plan and integrate_fix to Claude models', () => {
    expect(taskModelArgs()).toEqual(['--model', 'plan=claude:opus', '--model', 'integrate_fix=claude:sonnet']);
  });
});
