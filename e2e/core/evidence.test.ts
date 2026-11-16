import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { repoHash } from '@orchestra/core';
import { evaluateChecklist } from '../helpers/checklist.ts';
import { startCoreHarness } from '../helpers/core-harness.ts';

function createMockDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      state TEXT NOT NULL,
      mode TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      integration_branch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      integration_json TEXT
    );

    CREATE TABLE plans (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      author_agent TEXT NOT NULL,
      body_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE subtasks (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      state TEXT NOT NULL,
      assigned_agent TEXT,
      branch TEXT,
      review_round INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      subtask_id TEXT,
      kind TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      state TEXT NOT NULL,
      started_at INTEGER,
      ended_at INTEGER
    );

    CREATE TABLE reviews (
      id TEXT PRIMARY KEY,
      subtask_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      verdict TEXT NOT NULL,
      body_json TEXT NOT NULL
    );

    CREATE TABLE permission_requests (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      decision TEXT,
      decided_by TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_id TEXT,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
  `);
  return db;
}

describe('evaluateChecklist', () => {
  it('evaluates all 9 criteria as true when data is present', () => {
    const db = createMockDb();

    // 1. Plan by Claude
    db.exec(`
      INSERT INTO tasks VALUES ('task-1', 'title', 'desc', 'completed', 'auto', 'base', 'orchestra/task-1', 1000, 2000, null);
      INSERT INTO plans VALUES ('plan-1', 'task-1', 1, 'claude', '{}', 'approved', 1100);
      INSERT INTO subtasks VALUES ('sub-1', 'task-1', 'plan-1', 'S1', 'Subtask 1', '{}', 'merged', 'claude', 'orchestra/task-1/S1', 1);
      INSERT INTO subtasks VALUES ('sub-2', 'task-1', 'plan-1', 'S2', 'Subtask 2', '{}', 'merged', 'codex', 'orchestra/task-1/S2', 0);
    `);

    // 2. Parallel implement runs (overlapping in time)
    db.exec(`
      INSERT INTO runs VALUES ('run-impl-1', 'task-1', 'sub-1', 'implement', 'claude', 'succeeded', 1200, 1600);
      INSERT INTO runs VALUES ('run-impl-2', 'task-1', 'sub-2', 'implement', 'codex', 'succeeded', 1300, 1700);
    `);

    // 3. Review request_changes and fix run
    db.exec(`
      INSERT INTO runs VALUES ('run-rev-1', 'task-1', 'sub-1', 'review', 'codex', 'succeeded', 1650, 1700);
      INSERT INTO reviews VALUES ('rev-1', 'sub-1', 'run-rev-1', 1, 'request_changes', '{"verdict":"request_changes"}');
      INSERT INTO runs VALUES ('run-fix-1', 'task-1', 'sub-1', 'fix', 'claude', 'succeeded', 1710, 1800);
    `);

    // 4 & 5. integration.result ok: true and verify passed
    db.exec(`
      INSERT INTO events (task_id, type, payload_json, ts) VALUES
        ('task-1', 'integration.result', '{"scope":"attempt","ok":true,"attempt":1}', 1850);
    `);

    // 6. keep_branch decision
    db.exec(`
      INSERT INTO events (task_id, type, payload_json, ts) VALUES
        ('task-1', 'task.state_changed', '{"from":"awaiting_user_review","to":"completed","reason":"review approved (keep_branch)"}', 1900);
    `);

    // 7. Permission request from Codex
    db.exec(`
      INSERT INTO permission_requests VALUES
        ('perm-1', 'run-impl-2', 'exec_command', '{"command":"npm test"}', 'allow_once', 'policy', 1350);
    `);

    // Mock git helper
    const mockGit = {
      git: (args: string[]) => {
        if (args[0] === 'status') return '';
        if (args[0] === 'branch') return '  orchestra/task-1\n  orchestra/task-1/S1\n  orchestra/task-1/S2';
        return '';
      },
    };

    const result = evaluateChecklist(db, mockGit);
    expect(result.ok).toBe(true);
    expect(result.criteria).toHaveLength(9);
    for (const c of result.criteria) {
      expect(c.ok).toBe(true);
    }
  });

  it('detects missing criteria', () => {
    const db = createMockDb();
    // Empty db
    const mockGit = {
      git: (args: string[]) => {
        if (args[0] === 'status') return ' M src/math.js';
        return '';
      },
    };

    const result = evaluateChecklist(db, mockGit);
    expect(result.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'planner_claude')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'parallel_implement')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'review_fix_loop')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'integration_ok')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'verify_passed')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'keep_branch')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'codex_permissions')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'git_clean')?.ok).toBe(false);
    expect(result.criteria.find((c) => c.id === 'orchestra_branches')?.ok).toBe(false);
  });

  it('evaluates review-fix loop correctly on live mock-agent harness run', async () => {
    const h = await startCoreHarness({ scenarioCase: 'review-fix' });
    try {
      const detail = await h.createAndDrive({ title: 'review-fix-test' });
      expect(detail.task.state).toBe('completed');

      const dbPath = path.join(h.home, 'repos', repoHash(h.repo.path), 'orchestra.db');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const result = evaluateChecklist(db, h.repo);
        // In review-fix scenario: review request_changes then fix run took place!
        const reviewFixCrit = result.criteria.find((c) => c.id === 'review_fix_loop');
        expect(reviewFixCrit?.ok).toBe(true);

        const plannerCrit = result.criteria.find((c) => c.id === 'planner_claude');
        expect(plannerCrit?.ok).toBe(true);

        const gitCleanCrit = result.criteria.find((c) => c.id === 'git_clean');
        expect(gitCleanCrit?.ok).toBe(true);

        const branchCrit = result.criteria.find((c) => c.id === 'orchestra_branches');
        expect(branchCrit?.ok).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await h.cleanup();
    }
  });
});
