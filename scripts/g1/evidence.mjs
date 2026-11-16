import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { orchestraHome, repoHash } from '../../packages/core/src/util/paths.ts';
import { evaluateChecklist } from './checklist.ts';

const USAGE = `Usage: node scripts/g1/evidence.mjs <repoPath | dbPath> [--task <id>] [--planner <id>] [--agents <a>,<b>]

Defaults: the most recent task, planner "claude", agents "claude,9router".
Exit code 0 when every G1 criterion is met, 1 otherwise, 2 on a usage error.`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      task: { type: 'string' },
      planner: { type: 'string' },
      agents: { type: 'string' },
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
const agents = values.agents?.split(',').map((a) => a.trim());
if (!target || (agents && agents.length !== 2)) {
  console.error(USAGE);
  process.exit(2);
}

let dbPath;
let repoPath = null;
const stat = existsSync(target) ? statSync(target) : null;
if (stat?.isFile() && target.endsWith('.db')) {
  // A bare DB has no repo next to it: the git criteria report that they could not be checked.
  dbPath = path.resolve(target);
} else {
  repoPath = path.resolve(target);
  dbPath = path.join(orchestraHome(), 'repos', repoHash(repoPath), 'orchestra.db');
}

if (!existsSync(dbPath)) {
  console.error(`Database not found at "${dbPath}". Make sure Orchestra has run for this repository.`);
  process.exit(1);
}

console.log('--- Orchestra G1 Evidence Evaluation ---');
console.log(`Repo path: ${repoPath ?? '(none)'}`);
console.log(`DB path:   ${dbPath}`);

const db = new DatabaseSync(dbPath, { readOnly: true });
let result;
try {
  result = evaluateChecklist(db, repoPath ?? undefined, {
    taskId: values.task,
    planner: values.planner,
    agents,
  });
} finally {
  db.close();
}

console.log(`Task:      ${result.taskId ?? '(none)'}\n`);
const total = result.criteria.length;
for (const [index, c] of result.criteria.entries()) {
  console.log(`${c.ok ? '✅' : '❌'} [${index + 1}/${total}] ${c.label}`);
  console.log(`   ${c.detail}`);
  for (const b of c.branches ?? []) console.log(`     - ${b}`);
  console.log('');
}
console.log('----------------------------------------');
console.log(result.ok ? 'Result: ALL G1 CRITERIA MET ✅' : 'Result: SOME G1 CRITERIA NOT MET ❌');
process.exit(result.ok ? 0 : 1);
