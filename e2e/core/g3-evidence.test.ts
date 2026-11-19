import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateG3, type EvaluateG3Options, type G3Result } from '../helpers/g3-checklist.ts';

type CoreDb = { sqlite: { exec(sql: string): void }; close(): void };

/**
 * A core module, imported through a URL so that the e2e TypeScript project (which lists only e2e files) does not
 * take in core sources. The fixture DB gets the core's real schema from its own migrations.
 */
async function core<T>(file: string): Promise<T> {
  return (await import(new URL(`../../packages/core/src/${file}`, import.meta.url).href)) as T;
}
const { openDb } = await core<{ openDb(file: string): CoreDb }>('store/db.ts');
const { migrate } = await core<{ migrate(db: CoreDb): number }>('store/migrate.ts');
const { repoHash } = await core<{ repoHash(repo: string): string }>('util/paths.ts');

const INTELLIJ = 'IntelliJ IDEA';
const VSCODE = 'Visual Studio Code';
const TASK = '01G3TASK';
const LOG_LINE = '2026-11-19 10:00:00,000 [  12345]   INFO - #io.github.kuonbui.orchestra.ide.DiffOpener - Orchestra: opened diff src/allocate.js abc123..def456';

let dir: string;
let files = 0;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g3-evidence-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A DB with the core's real schema and a task that meets all 8 criteria, then `tweak` run on it. */
function makeDb(tweak = '', file = path.join(dir, `orchestra-${++files}.db`)): string {
  const db = openDb(file);
  try {
    migrate(db);
    db.sqlite.exec(`
    INSERT INTO tasks (id, title, description, state, mode, base_commit, integration_branch, created_at, updated_at,
                       created_by_kind, created_by_name)
      VALUES ('${TASK}', 't', 'd', 'completed', 'step', 'base', 'orchestra/${TASK}', 1000, 9000, 'ide', '${INTELLIJ}');
    INSERT INTO plans (id, task_id, version, author_agent, body_json, status, created_at, approved_by_kind, approved_by_name)
      VALUES ('p1', '${TASK}', 1, '9router', '{}', 'approved', 1100, 'ide', '${VSCODE}');
    INSERT INTO subtasks (id, task_id, plan_id, key, title, spec_json, state, assigned_agent, review_round) VALUES
      ('s1', '${TASK}', 'p1', 'S1', 'compareVersions', '{}', 'merged', 'agy', 1),
      ('s2', '${TASK}', 'p1', 'S2', 'allocate', '{}', 'merged', '9router', 0);
    INSERT INTO runs (id, task_id, subtask_id, kind, agent_id, state, started_at, ended_at, model) VALUES
      ('r-plan', '${TASK}', NULL, 'plan', '9router', 'succeeded', 1050, 1090, 'ag/gemini-3.8-flash-high'),
      ('r-impl-s1', '${TASK}', 's1', 'implement', 'agy', 'succeeded', 1200, 1600, 'gemini-3-pro'),
      ('r-impl-s2', '${TASK}', 's2', 'implement', '9router', 'succeeded', 1250, 1500, 'gcli/grok-4.6'),
      ('r-rev-s2', '${TASK}', 's2', 'review', 'agy', 'succeeded', 1550, 1650, 'gemini-3-pro'),
      ('r-rev-s1', '${TASK}', 's1', 'review', '9router', 'succeeded', 1700, 1750, 'gcli/grok-4.6'),
      ('r-fix-s1', '${TASK}', 's1', 'fix', 'agy', 'succeeded', 1760, 1800, 'gemini-3-pro'),
      ('r-rev2-s1', '${TASK}', 's1', 'review', '9router', 'succeeded', 1810, 1850, 'gcli/grok-4.6');
    INSERT INTO reviews (id, subtask_id, run_id, round, verdict, body_json) VALUES
      ('v-s2', 's2', 'r-rev-s2', 0, 'approve', '{}'),
      ('v-s1', 's1', 'r-rev-s1', 0, 'request_changes', '{}'),
      ('v2-s1', 's1', 'r-rev2-s1', 1, 'approve', '{}');
    INSERT INTO permission_requests (id, run_id, tool, detail_json, decision, decided_by, created_at, decided_at,
                                     decided_by_kind, decided_by_name) VALUES
      ('q1', 'r-impl-s1', 'terminal', '{"command":"npm test"}', 'allow_once', 'user', 1300, 1310, 'ide', '${INTELLIJ}'),
      ('q2', 'r-impl-s2', 'terminal', '{"command":"npm test"}', 'allow_once', 'user', 1320, 1330, 'ide', '${INTELLIJ}');
    INSERT INTO events (task_id, type, payload_json, ts) VALUES
      ('${TASK}', 'integration.result', '{"scope":"command","ok":true,"attempt":1,"command":"node --test","exitCode":0}', 1900),
      ('${TASK}', 'integration.result', '{"scope":"attempt","ok":true,"attempt":1,"source":"config","commands":["node --test"]}', 1901),
      ('${TASK}', 'task.state_changed', '{"from":"awaiting_user_review","to":"completed","reason":"review approved (keep_branch)","decidedBy":{"clientKind":"ide","clientName":"${INTELLIJ}"}}', 2000);
  `);
    if (tweak) db.sqlite.exec(tweak);
  } finally {
    db.close();
  }
  return file;
}

function ideaLog(content = `${LOG_LINE}\n`): string {
  const file = path.join(dir, `idea-${++files}.log`);
  writeFileSync(file, content);
  return file;
}

const cleanGit = {
  git: (args: string[]) => {
    if (args[0] === 'status') return '';
    if (args[0] === 'branch') return `  orchestra/${TASK}\n  orchestra/${TASK}/S1\n  orchestra/${TASK}/S2`;
    return '';
  },
};

function evaluate(tweak = '', options: Partial<EvaluateG3Options> = {}): G3Result {
  return evaluateG3(makeDb(tweak), {
    repo: dir,
    intellijName: INTELLIJ,
    vscodeName: VSCODE,
    ideaLog: ideaLog(),
    git: cleanGit,
    run: { vscodeSawLiveUpdate: true },
    ...options,
  });
}

function failsOnly(result: G3Result, id: string): void {
  expect(result.pass).toBe(false);
  expect(result.required.filter((c) => !c.ok).map((c) => c.id)).toEqual([id]);
}

describe('evaluateG3', () => {
  it('passes all 8 required criteria on a task run across IntelliJ and VS Code', () => {
    const result = evaluate();
    expect(result.required.map((c) => c.id)).toEqual([
      'shared-board',
      'intellij-permissions',
      'agy-work',
      'integration',
      'no-skip',
      'keep-branch-intellij',
      'diff-in-intellij',
      'repo-clean',
    ]);
    expect(result.required.filter((c) => !c.ok)).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.taskId).toBe(TASK);
    expect(result.advisory.map((c) => c.id)).toEqual(['parallel', 'review-fix', 'models', 'retries', 'budget-resumes']);
  });

  it('fails shared-board when the plan was approved from IntelliJ', () => {
    failsOnly(evaluate(`UPDATE plans SET approved_by_name = '${INTELLIJ}'`), 'shared-board');
  });

  it('fails shared-board when the planner approved the plan itself (auto mode)', () => {
    failsOnly(evaluate('UPDATE plans SET approved_by_kind = NULL, approved_by_name = NULL'), 'shared-board');
  });

  it('fails shared-board when the task was created from VS Code', () => {
    failsOnly(evaluate(`UPDATE tasks SET created_by_name = '${VSCODE}'`), 'shared-board');
  });

  it('fails shared-board when the driver did not see the VS Code board update live', () => {
    failsOnly(evaluate('', { run: { vscodeSawLiveUpdate: false } }), 'shared-board');
    failsOnly(evaluate('', { run: undefined }), 'shared-board');
  });

  it('fails intellij-permissions on a timeout', () => {
    failsOnly(
      evaluate(`INSERT INTO permission_requests (id, run_id, tool, detail_json, decision, decided_by, created_at)
                VALUES ('q3', 'r-impl-s1', 'terminal', '{}', 'reject', 'timeout', 1400)`),
      'intellij-permissions',
    );
  });

  it('fails intellij-permissions without an agy question answered in IntelliJ', () => {
    failsOnly(evaluate(`UPDATE permission_requests SET run_id = 'r-impl-s2'`), 'intellij-permissions');
  });

  it('fails intellij-permissions when the questions were answered in VS Code', () => {
    failsOnly(evaluate(`UPDATE permission_requests SET decided_by_name = '${VSCODE}'`), 'intellij-permissions');
  });

  it('fails agy-work when S1 was implemented by 9router', () => {
    // agy still answered a question in IntelliJ, during its review of S2.
    failsOnly(
      evaluate(`UPDATE runs SET agent_id = '9router' WHERE id IN ('r-impl-s1', 'r-fix-s1');
                UPDATE permission_requests SET run_id = 'r-rev-s2' WHERE id = 'q1'`),
      'agy-work',
    );
  });

  it('fails agy-work when another agent took S1 over after a retry', () => {
    failsOnly(
      evaluate(`INSERT INTO runs (id, task_id, subtask_id, kind, agent_id, state, started_at, ended_at)
                VALUES ('r-impl-s1-b', '${TASK}', 's1', 'implement', '9router', 'succeeded', 1610, 1690)`),
      'agy-work',
    );
  });

  it('passes agy-work when agy retried S1 itself', () => {
    const result = evaluate(`INSERT INTO runs (id, task_id, subtask_id, kind, agent_id, state, started_at, ended_at)
                             VALUES ('r-impl-s1-0', '${TASK}', 's1', 'implement', 'agy', 'failed', 1150, 1190)`);
    expect(result.pass).toBe(true);
    expect(result.advisory.find((c) => c.id === 'retries')?.detail).toContain('1 subtask retried');
  });

  it('fails agy-work when S1 did not finish', () => {
    failsOnly(evaluate(`UPDATE subtasks SET state = 'failed' WHERE id = 's1'`), 'agy-work');
  });

  it("fails agy-work when 9router's last review of S1 is not approve", () => {
    failsOnly(evaluate(`UPDATE reviews SET verdict = 'request_changes' WHERE id = 'v2-s1'`), 'agy-work');
  });

  it('fails agy-work when S1 was reviewed by agy instead of 9router', () => {
    failsOnly(evaluate(`UPDATE runs SET agent_id = 'agy' WHERE id IN ('r-rev-s1', 'r-rev2-s1')`), 'agy-work');
  });

  it('fails agy-work when S2 was implemented by agy', () => {
    failsOnly(evaluate(`UPDATE runs SET agent_id = 'agy' WHERE id = 'r-impl-s2'`), 'agy-work');
  });

  it('fails agy-work without an agy review run on S2', () => {
    failsOnly(evaluate(`UPDATE runs SET agent_id = '9router' WHERE id = 'r-rev-s2'`), 'agy-work');
  });

  it('accepts any valid verdict from the agy review of S2', () => {
    expect(evaluate(`UPDATE reviews SET verdict = 'request_changes' WHERE id = 'v-s2'`).pass).toBe(true);
  });

  it('fails integration when no verify attempt passed', () => {
    failsOnly(
      evaluate(`DELETE FROM events WHERE type = 'integration.result' AND payload_json LIKE '%"scope":"attempt"%'`),
      'integration',
    );
  });

  it('fails integration when the passing attempt ran no verify command', () => {
    failsOnly(
      evaluate(`UPDATE events SET payload_json = '{"scope":"attempt","ok":true,"attempt":1,"commands":[]}'
                WHERE payload_json LIKE '%"scope":"attempt"%'`),
      'integration',
    );
  });

  it('fails no-skip on a skipped subtask', () => {
    failsOnly(
      evaluate(`INSERT INTO events (task_id, type, payload_json, ts)
                VALUES ('${TASK}', 'subtask.state_changed', '{"subtaskId":"s2","from":"failed","to":"skipped"}', 1700)`),
      'no-skip',
    );
  });

  it('fails keep-branch-intellij when the decision came from VS Code', () => {
    failsOnly(
      evaluate(`UPDATE events SET payload_json = REPLACE(payload_json, '${INTELLIJ}', '${VSCODE}') WHERE type = 'task.state_changed'`),
      'keep-branch-intellij',
    );
  });

  it('fails keep-branch-intellij when the task was merged instead', () => {
    failsOnly(
      evaluate(`UPDATE events SET payload_json = REPLACE(payload_json, 'review approved (keep_branch)', 'review approved (merge)')
                WHERE type = 'task.state_changed'`),
      'keep-branch-intellij',
    );
  });

  it('fails diff-in-intellij without the log line', () => {
    failsOnly(evaluate('', { ideaLog: ideaLog('2026-11-19 INFO - something else\n') }), 'diff-in-intellij');
  });

  it('fails diff-in-intellij when the log file does not exist', () => {
    failsOnly(evaluate('', { ideaLog: path.join(dir, 'missing.log') }), 'diff-in-intellij');
  });

  it('fails repo-clean on a dirty working tree', () => {
    const dirty = { git: (args: string[]) => (args[0] === 'status' ? ' M src/math.js' : cleanGit.git(args)) };
    failsOnly(evaluate('', { git: dirty }), 'repo-clean');
  });

  it('fails repo-clean when the task branches are gone', () => {
    const none = { git: (args: string[]) => (args[0] === 'branch' ? '' : cleanGit.git(args)) };
    failsOnly(evaluate('', { git: none }), 'repo-clean');
  });

  it('records agy models and the driver retries and resumes in advisory lines only', () => {
    const result = evaluate('', {
      run: {
        vscodeSawLiveUpdate: true,
        retried: [{ key: 'S1', accepted: true }],
        budgetResumes: [{ metric: 'usd', current: 1.2, limit: 1, newLimit: 2 }],
      },
    });
    expect(result.pass).toBe(true);
    const line = (id: string) => result.advisory.find((c) => c.id === id)?.detail ?? '';
    expect(line('models')).toContain('agy: gemini-3-pro');
    expect(line('review-fix')).toContain('1 loops');
    expect(line('parallel')).toContain('overlapped');
    expect(line('retries')).toContain('driver: 1 retry (S1)');
    expect(line('budget-resumes')).toContain('driver: 1 resume');
  });

  it('grades the partner agent named in the options (9router by default)', () => {
    expect(evaluate().required.find((c) => c.id === 'agy-work')?.detail).toContain('S2: 9router implemented');
    failsOnly(evaluate('', { partner: 'claude' }), 'agy-work');
  });

  it('reads the task named in the options, not only the latest one', () => {
    const result = evaluate(
      `INSERT INTO tasks (id, title, description, state, mode, base_commit, integration_branch, created_at, updated_at)
       VALUES ('01LATER', 't', 'd', 'planning', 'auto', 'base', 'orchestra/01LATER', 5000, 5000)`,
      { taskId: TASK },
    );
    expect(result.taskId).toBe(TASK);
    expect(result.pass).toBe(true);
    expect(evaluate('', { taskId: 'nope' }).pass).toBe(false);
  });
});

describe('scripts/g3/evidence.mjs', () => {
  const script = path.resolve(import.meta.dirname, '../../scripts/g3/evidence.mjs');

  /** A real git repo with a kept task branch, and the DB where the core keeps it under ORCHESTRA_HOME. */
  function setup() {
    const repo = path.join(dir, 'repo');
    const home = path.join(dir, 'home');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    git('branch', `orchestra/${TASK}`);
    const dbDir = path.join(home, 'repos', repoHash(repo));
    mkdirSync(dbDir, { recursive: true });
    makeDb('', path.join(dbDir, 'orchestra.db'));
    const runJson = path.join(dir, 'run.json');
    writeFileSync(runJson, JSON.stringify({ taskId: TASK, vscodeSawLiveUpdate: true }));
    return { repo, home, runJson };
  }

  function run(args: string[], home: string) {
    return spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ORCHESTRA_HOME: home },
    });
  }

  it('exits 0 and prints G3 PASS when all 8 pass', () => {
    const { repo, home, runJson } = setup();
    const res = run(
      [repo, '--intellij-name', INTELLIJ, '--vscode-name', VSCODE, '--idea-log', ideaLog(), '--run-json', runJson],
      home,
    );
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain(`Task:      ${TASK}`);
    expect(res.stdout).toContain('G3 PASS');
    expect(res.status).toBe(0);
  });

  it('exits 1 when a criterion fails', () => {
    const { repo, home, runJson } = setup();
    const res = run(
      [repo, '--intellij-name', INTELLIJ, '--vscode-name', VSCODE, '--idea-log', ideaLog('nothing\n'), '--run-json', runJson],
      home,
    );
    expect(res.stdout).toContain('G3 FAIL');
    expect(res.status).toBe(1);
  });

  it('exits 2 without the IDE names or the idea.log path', () => {
    const { repo, home } = setup();
    const res = run([repo, '--intellij-name', INTELLIJ], home);
    expect(res.stderr).toContain('--vscode-name');
    expect(res.status).toBe(2);
  });
});
