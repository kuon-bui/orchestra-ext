#!/usr/bin/env node
// Grades a G4 run (spec 2026-11-20-p4-design.md §5.7), read-only on the DB and the repo:
//
//   node scripts/g4/evidence.mjs <repo> [--task <id>] [--out <evidence.json>]
//
// The DB is the core's <ORCHESTRA_HOME or ~/.orchestra>/repos/<repoHash>/orchestra.db; the task is --task, else the
// latest task of the DB. The seven checks are e2e/helpers/g4-checklist.ts; whether the task's integration branch exists
// is asked of git in <repo> here. --out writes the result as JSON. Exit 0 only when all 7 checks pass, 1 when one
// fails, 2 on bad arguments, a missing DB or a missing task.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { orchestraHome, repoHash } from '../../packages/core/src/util/paths.ts';
import { evaluateG4 } from '../../e2e/helpers/g4-checklist.ts';

const USAGE = 'Usage: node scripts/g4/evidence.mjs <repo> [--task <id>] [--out <evidence.json>]';

function fail(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      task: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
} catch (err) {
  fail(err.message);
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!positionals[0]) fail('Error: <repo> is required');

const repo = path.resolve(positionals[0]);
const dbPath = path.join(orchestraHome(), 'repos', repoHash(repo), 'orchestra.db');
if (!existsSync(dbPath)) fail(`Error: no Orchestra database for ${repo} at ${dbPath}`);

/** True when `branch` is a local branch of the repo. */
function branchExists(branch) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
let taskId;
let branch;
let result;
try {
  const task = values.task
    ? db.prepare('SELECT id, integration_branch FROM tasks WHERE id = ?').get(values.task)
    : db.prepare('SELECT id, integration_branch FROM tasks ORDER BY created_at DESC LIMIT 1').get();
  if (!task) fail(`Error: ${values.task ? `task ${values.task} not found` : 'no task'} in ${dbPath}`);
  taskId = task.id;
  branch = task.integration_branch;
  result = evaluateG4(db, taskId, { branchExists: branchExists(branch) });
} finally {
  db.close();
}

const passed = result.checks.filter((c) => c.ok).length;
const total = result.checks.length;
console.log('--- Orchestra G4 Evidence ---');
console.log(`Repo:      ${repo}`);
console.log(`DB:        ${dbPath}`);
console.log(`Task:      ${taskId}`);
console.log(`Branch:    ${branch}\n`);
for (const [index, c] of result.checks.entries()) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'} [${index + 1}/${total}] ${c.id}`);
  console.log(`     ${c.detail}`);
}
console.log('');
console.log(`Result: G4 ${result.pass ? 'PASS' : 'FAIL'} ${passed}/${total}`);

if (values.out) {
  const out = path.resolve(values.out);
  mkdirSync(path.dirname(out), { recursive: true });
  const evidence = { repo, db: dbPath, taskId, integrationBranch: branch, pass: result.pass, passed, total, checks: result.checks };
  writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
}
process.exit(result.pass ? 0 : 1);
