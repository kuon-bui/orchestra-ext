#!/usr/bin/env node
// Grades a G3 run (spec 2026-11-18-p3-g3-design.md §5.7), read-only:
//
//   node scripts/g3/evidence.mjs <repo> --intellij-name <name> --vscode-name <name> --idea-log <path>
//                                [--run-json <path>] [--task <id>] [--partner <agent>]
//
// The DB is the core's <ORCHESTRA_HOME or ~/.orchestra>/repos/<repoHash>/orchestra.db. The task is --task, else the
// taskId of run.json, else the latest task. Exit 0 only when all 8 required criteria pass, 1 when one fails, 2 on
// bad arguments or a missing DB.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { orchestraHome, repoHash } from '../../packages/core/src/util/paths.ts';
import { evaluateG3 } from '../../e2e/helpers/g3-checklist.ts';

const USAGE = `Usage: node scripts/g3/evidence.mjs <repo> --intellij-name <name> --vscode-name <name> --idea-log <path> [--run-json <path>] [--task <id>] [--partner <agent>]`;

function fail(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      'intellij-name': { type: 'string' },
      'vscode-name': { type: 'string' },
      'idea-log': { type: 'string' },
      'run-json': { type: 'string' },
      task: { type: 'string' },
      partner: { type: 'string' },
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
for (const name of ['intellij-name', 'vscode-name', 'idea-log']) {
  if (!values[name]) fail(`Error: --${name} is required`);
}

const repo = path.resolve(positionals[0]);
const dbPath = path.join(orchestraHome(), 'repos', repoHash(repo), 'orchestra.db');
if (!existsSync(dbPath)) fail(`Error: no Orchestra database for ${repo} at ${dbPath}`);

let run;
if (values['run-json']) {
  try {
    run = JSON.parse(readFileSync(values['run-json'], 'utf8'));
  } catch (err) {
    fail(`Error: cannot read --run-json ${values['run-json']}: ${err.message}`);
  }
}

const result = evaluateG3(dbPath, {
  repo,
  taskId: values.task ?? run?.taskId,
  intellijName: values['intellij-name'],
  vscodeName: values['vscode-name'],
  ideaLog: path.resolve(values['idea-log']),
  run,
  ...(values.partner ? { partner: values.partner } : {}),
});

console.log('--- Orchestra G3 Evidence ---');
console.log(`Repo:      ${repo}`);
console.log(`DB:        ${dbPath}`);
console.log(`IntelliJ:  ${values['intellij-name']}`);
console.log(`VS Code:   ${values['vscode-name']}`);
console.log(`idea.log:  ${path.resolve(values['idea-log'])}`);
console.log(`run.json:  ${values['run-json'] ? path.resolve(values['run-json']) : '(none)'}`);
console.log(`Task:      ${result.taskId ?? '(none)'}\n`);

console.log(`=== Required (${result.required.filter((c) => c.ok).length}/${result.required.length}) ===`);
for (const [index, c] of result.required.entries()) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'} [${index + 1}/${result.required.length}] ${c.id}: ${c.label}`);
  console.log(`     ${c.detail}`);
  for (const b of c.branches ?? []) console.log(`       - ${b}`);
}
console.log('\n=== Advisory (recorded, never fails G3) ===');
for (const c of result.advisory) {
  console.log(`${c.ok ? 'yes ' : 'no  '} ${c.id}: ${c.label}`);
  console.log(`     ${c.detail}`);
}
console.log('');
console.log(result.pass ? 'Result: G3 PASS' : 'Result: G3 FAIL');
process.exit(result.pass ? 0 : 1);
