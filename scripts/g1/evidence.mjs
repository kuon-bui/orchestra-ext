import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { orchestraHome, repoHash } from '../../packages/core/src/util/paths.ts';
import { evaluateChecklist } from './checklist.ts';

const target = process.argv[2];
if (!target || target === '-h' || target === '--help') {
  console.log('Usage: node scripts/g1/evidence.mjs <repoPath | dbPath>');
  process.exit(target ? 0 : 2);
}

let dbPath = '';
let repoPath = '';

try {
  const stat = existsSync(target) ? statSync(target) : null;
  if (stat?.isFile() && target.endsWith('.db')) {
    dbPath = path.resolve(target);
    repoPath = path.dirname(dbPath);
  } else if (existsSync(path.join(target, 'orchestra.db'))) {
    dbPath = path.resolve(path.join(target, 'orchestra.db'));
    repoPath = path.resolve(target);
  } else {
    repoPath = path.resolve(target);
    const hash = repoHash(repoPath);
    dbPath = path.join(orchestraHome(), 'repos', hash, 'orchestra.db');
  }
} catch (err) {
  console.error(`Error resolving target path "${target}":`, err.message);
  process.exit(1);
}

if (!existsSync(dbPath)) {
  console.error(`Database not found at "${dbPath}".`);
  console.error(`Make sure Orchestra has run for this repository.`);
  process.exit(1);
}

console.log('--- Orchestra G1 Evidence Evaluation ---');
console.log(`Repo path: ${repoPath}`);
console.log(`DB path:   ${dbPath}\n`);

const db = new DatabaseSync(dbPath, { readOnly: true });

try {
  const result = evaluateChecklist(db, repoPath);

  for (const [index, c] of result.criteria.entries()) {
    const mark = c.ok ? '✅' : '❌';
    console.log(`${mark} [${index + 1}/9] ${c.label}`);
    console.log(`   ${c.detail}`);
    if (c.branches && c.branches.length > 0) {
      for (const b of c.branches) {
        console.log(`     - ${b}`);
      }
    }
    console.log('');
  }

  console.log('----------------------------------------');
  if (result.ok) {
    console.log('Result: ALL G1 CRITERIA MET ✅');
    process.exit(0);
  } else {
    console.log('Result: SOME G1 CRITERIA NOT MET ❌');
    process.exit(1);
  }
} finally {
  db.close();
}
