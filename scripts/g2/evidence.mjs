import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { orchestraHome, repoHash } from '../../packages/core/src/util/paths.ts';
import { evaluateG2 } from '../../e2e/helpers/g2-checklist.ts';

const USAGE = `Usage: node scripts/g2/evidence.mjs <repoPath | dbPath> --ide-name <name> [--diff-evidence <json|file>] [--strict] [--task <id>]

Exit code 0 when all required G2 criteria pass (and with --strict, loop advisory checks too).`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      'ide-name': { type: 'string' },
      'diff-evidence': { type: 'string' },
      strict: { type: 'boolean', default: false },
      task: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
} catch (err) {
  console.error(err.message);
  console.error(USAGE);
  process.exit(2);
}

const { values, positionals } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const target = positionals[0];
const ideName = values['ide-name'];

if (!target) {
  console.error('Error: target repo or db path is required');
  console.error(USAGE);
  process.exit(2);
}

let dbPath;
let repoPath = null;
const stat = existsSync(target) ? statSync(target) : null;
if (stat?.isFile() && target.endsWith('.db')) {
  dbPath = path.resolve(target);
} else {
  repoPath = path.resolve(target);
  dbPath = path.join(orchestraHome(), 'repos', repoHash(repoPath), 'orchestra.db');
}

if (!existsSync(dbPath)) {
  console.error(`Database not found at "${dbPath}". Make sure Orchestra has run for this repository.`);
  process.exit(1);
}

let diffEvidence;
if (values['diff-evidence']) {
  const raw = values['diff-evidence'];
  if (existsSync(raw)) {
    try {
      diffEvidence = JSON.parse(readFileSync(raw, 'utf8'));
    } catch (err) {
      console.error(`Failed to parse diff-evidence file: ${err.message}`);
    }
  } else {
    try {
      diffEvidence = JSON.parse(raw);
    } catch {
      diffEvidence = { tabTitle: raw, screenshot: '' };
    }
  }
}

console.log('--- Orchestra G2 Evidence Evaluation ---');
console.log(`Repo path: ${repoPath ?? '(none)'}`);
console.log(`DB path:   ${dbPath}`);
console.log(`IDE name:  ${ideName ?? '(any)'}`);
console.log(`Strict:    ${values.strict ? 'yes' : 'no'}`);

const db = new DatabaseSync(dbPath, { readOnly: true });
let result;
try {
  result = evaluateG2(db, {
    repoPath: repoPath ?? undefined,
    taskId: values.task,
    ideName,
    diffEvidence,
    strict: values.strict,
  });
} finally {
  db.close();
}

console.log(`Task:      ${result.taskId ?? '(none)'}\n`);

console.log('=== Required Criteria (8/8) ===');
for (const [index, c] of result.required.entries()) {
  console.log(`${c.ok ? '✅' : '❌'} [${index + 1}/${result.required.length}] ${c.label ?? c.id}`);
  console.log(`   ${c.detail}`);
  for (const b of c.branches ?? []) console.log(`     - ${b}`);
  console.log('');
}

console.log('=== Advisory Criteria ===');
for (const [index, c] of result.advisory.entries()) {
  console.log(`${c.ok ? 'ℹ️ ' : '⚠️ '} [${index + 1}/${result.advisory.length}] ${c.label ?? c.id}`);
  console.log(`   ${c.detail}`);
  console.log('');
}

console.log('----------------------------------------');
console.log(result.pass ? 'Result: G2 PASS ✅' : 'Result: G2 FAIL ❌');
process.exit(result.pass ? 0 : 1);
