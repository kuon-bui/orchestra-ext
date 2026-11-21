import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoHash } from '@orchestra/core';
import { g4MockAgents } from '../../scripts/g2/mock-home.mjs';
import { buildRepoConfig } from '../helpers/g1-task.ts';
import { startCoreHarness } from '../helpers/core-harness.ts';
import { evaluateG4, G4_CHECK_IDS, type G4Result } from '../helpers/g4-checklist.ts';

const EVIDENCE = fileURLToPath(new URL('../../scripts/g4/evidence.mjs', import.meta.url));

// The DB every case grades: the real core runs the G4 mock scenario (e2e/fixtures/scenarios/g4, the P4.4 `continue`
// case for the G4 mock home) the way run-g4.mjs drives it from the board. S1 merges while S2's implement run sleeps,
// README.md in the main repo is edited, the task fails with main_repo_modified, the edit is undone, the task is
// continued with the confirmation, reaches awaiting_user_review and the branch is kept.
let dir: string;
let baseDb: string;
let taskId: string;
let evidence: { status: number | null; stdout: string; json: unknown };
let files = 0;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g4-evidence-'));
  baseDb = path.join(dir, 'base.db');
  // S2's implement run sleeps 15 s: longer than the harness's default idle and hard timeouts.
  const h = await startCoreHarness({
    scenarioCase: 'g4',
    agents: () => g4MockAgents(),
    roles: buildRepoConfig().roles as Record<string, unknown>,
    verify: ['node --test'],
    limits: { runHardTimeoutSec: 60, runIdleTimeoutSec: 40 },
  });
  try {
    ({ taskId } = await h.client.call('task.create', { title: 'g4', description: 'g4 mock scenario', mode: 'auto' }));

    const deadline = Date.now() + 60_000;
    for (;;) {
      const detail = await h.client.call('task.get', { taskId });
      const s1 = detail.subtasks.find((s) => s.key === 'S1');
      const s2 = detail.subtasks.find((s) => s.key === 'S2');
      const s2Running = detail.runs.some((r) => r.subtaskId === s2?.id && r.kind === 'implement' && r.state === 'running');
      if (s1?.state === 'merged' && s2Running) break;
      if (Date.now() > deadline) throw new Error(`S1 never merged while S2 ran (task ${detail.task.state})`);
      await new Promise((r) => setTimeout(r, 100));
    }
    appendFileSync(path.join(h.repo.path, 'README.md'), 'edited by the user\n');
    const failed = await h.waitForTaskState(taskId, ['failed', 'awaiting_user_review', 'completed', 'cancelled']);
    expect(failed.task.failedReason).toBe('main_repo_modified');
    h.repo.git(['checkout', '--', 'README.md']);

    await h.client.call('task.continue', { taskId, confirmMainRepo: true });
    const review = await h.waitForTaskState(taskId, ['awaiting_user_review', 'failed', 'cancelled', 'completed']);
    expect(review.task.state).toBe('awaiting_user_review');
    await h.client.call('review.decide', { taskId, decision: 'keep_branch' });
    await h.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);

    const dbPath = path.join(h.home, 'repos', repoHash(h.repo.path), 'orchestra.db');
    const result = spawnSync(
      process.execPath,
      [EVIDENCE, h.repo.path, '--task', taskId, '--out', path.join(dir, 'evidence.json')],
      { env: { ...process.env, ORCHESTRA_HOME: h.home }, encoding: 'utf8' },
    );
    const out = path.join(dir, 'evidence.json');
    evidence = {
      status: result.status,
      stdout: `${result.stdout}${result.stderr}`,
      json: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined,
    };
    // A consistent copy (WAL included) while the core still owns the DB.
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    try {
      db.exec(`VACUUM INTO '${baseDb.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
  } finally {
    await h.cleanup();
  }
}, 180_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Grades a copy of the scenario DB after `tweak` ran on it; the integration branch exists unless told otherwise. */
function grade(tweak = '', options: { branchExists?: boolean } = { branchExists: true }): G4Result {
  const file = path.join(dir, `g4-${++files}.db`);
  copyFileSync(baseDb, file);
  const db = new DatabaseSync(file);
  try {
    if (tweak) db.exec(tweak);
    return evaluateG4(db, taskId, options);
  } finally {
    db.close();
  }
}

const failing = (result: G4Result) => result.checks.filter((c) => !c.ok).map((c) => c.id);

/** SQL for the seq of the first event matching `where`. */
const seqOf = (where: string) => `(SELECT MIN(seq) FROM events WHERE task_id = '${taskIdSql()}' AND ${where})`;
const taskIdSql = () => taskId.replaceAll("'", "''");
const FAILURE = `type = 'task.state_changed' AND json_extract(payload_json, '$.reason') = 'main_repo_modified'`;
const CONTINUE = `type = 'task.state_changed' AND json_extract(payload_json, '$.reason') = 'user continue'`;

describe('evaluateG4', () => {
  it('passes all 7 checks, in order, on the G4 mock scenario', () => {
    const result = grade();
    expect(result.checks.map((c) => c.id)).toEqual([...G4_CHECK_IDS]);
    expect(G4_CHECK_IDS).toEqual([
      'failed_by_main_repo',
      'continued',
      'merged_not_lost',
      'no_replan',
      'reached_review',
      'branch_kept',
      'activity_logged',
    ]);
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(result.pass).toBe(true);
  });

  it('failed_by_main_repo fails without the running → failed (main_repo_modified) event', () => {
    // continued and merged_not_lost are measured from that failure, so they fail with it.
    const result = grade(`DELETE FROM events WHERE ${FAILURE}`);
    expect(result.pass).toBe(false);
    expect(failing(result)).toEqual(['failed_by_main_repo', 'continued', 'merged_not_lost', 'no_replan']);
  });

  it('continued fails without the failed → running (user continue) event', () => {
    const result = grade(`DELETE FROM events WHERE ${CONTINUE}`);
    expect(failing(result)).toEqual(['continued', 'merged_not_lost', 'no_replan']);
  });

  it('merged_not_lost fails when a subtask merged before the failure is no longer merged at the continue', () => {
    // Make room between the failure and the continue (seqs doubled), then take S1 out of `merged` there.
    const result = grade(`
      UPDATE events SET seq = -seq;
      UPDATE events SET seq = -seq * 2;
      INSERT INTO events (seq, task_id, type, payload_json, ts)
        SELECT ${seqOf(FAILURE)} + 1, '${taskIdSql()}', 'subtask.state_changed',
               json_object('subtaskId', id, 'from', 'merged', 'to', 'ready', 'reason', 'lost'), 0
        FROM subtasks WHERE task_id = '${taskIdSql()}' AND key = 'S1';
    `);
    expect(failing(result)).toEqual(['merged_not_lost']);
    expect(result.checks.find((c) => c.id === 'merged_not_lost')?.detail).toMatch(/before the failure: 1 .*after the continue: 0/);
  });

  it('no_replan fails when a plan run started after the continue', () => {
    const result = grade(`
      INSERT INTO events (task_id, run_id, type, payload_json, ts)
        VALUES ('${taskIdSql()}', 'r-replan', 'run.started', '{"kind":"plan","agentId":"claude"}', 0);
    `);
    expect(failing(result)).toEqual(['no_replan']);
  });

  it('reached_review fails without a passing integration.result', () => {
    expect(failing(grade(`DELETE FROM events WHERE type = 'integration.result'`))).toEqual(['reached_review']);
    const lastFailed = grade(`
      UPDATE events SET payload_json = json_set(payload_json, '$.ok', json('false'))
        WHERE seq = (SELECT MAX(seq) FROM events WHERE type = 'integration.result');
    `);
    expect(failing(lastFailed)).toEqual(['reached_review']);
  });

  it('reached_review fails when the task did not reach awaiting_user_review or completed', () => {
    expect(failing(grade(`UPDATE tasks SET state = 'running'`))).toEqual(['reached_review']);
  });

  it('branch_kept fails when the integration branch is missing or was not checked', () => {
    expect(failing(grade('', { branchExists: false }))).toEqual(['branch_kept']);
    expect(failing(grade('', {}))).toEqual(['branch_kept']);
  });

  it('activity_logged fails when a subtask has no tool call in its runs', () => {
    const result = grade(`
      DELETE FROM events WHERE type = 'run.output' AND json_extract(payload_json, '$.kind') = 'tool_call'
        AND run_id IN (SELECT r.id FROM runs r JOIN subtasks s ON r.subtask_id = s.id WHERE s.key = 'S2');
    `);
    expect(failing(result)).toEqual(['activity_logged']);
    expect(result.checks.find((c) => c.id === 'activity_logged')?.detail).toMatch(/S2: 0/);
  });
});

describe('scripts/g4/evidence.mjs', () => {
  it('grades the scenario G4 PASS 7/7 with the git check of the integration branch and writes evidence.json', () => {
    expect(evidence.stdout).toContain('G4 PASS 7/7');
    expect(evidence.status).toBe(0);
    expect(evidence.json).toMatchObject({
      taskId,
      pass: true,
      checks: G4_CHECK_IDS.map((id) => ({ id, ok: true })),
    });
  });
});
