import { spawn } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { orchestraHome, repoHash } from '../packages/core/src/util/paths.ts';
import { MAIN_CLI, REPO_CONFIG, prepareSampleRepo } from './g1/task.mjs';

// Joint smoke check with 9router (handover-ms.md §6): 9router plans with a pinned model and implements with
// a model it picks from modelTiers; Claude is the other implementer and reviewer. Codex is not used.
const PLAN_PIN = 'plan=9router:ag/gemini-3.8-flash-high';

// The clamp task edits the existing src/math.js and test/math.test.js, so the G1 conventions are left out.
const sampleRepo = prepareSampleRepo({
  conventions: false,
  config: {
    roles: {
      planner: '9router',
      implementers: ['9router', 'claude'],
      reviewers: ['claude', '9router'],
    },
    orchestration: { ...REPO_CONFIG.orchestration, mode: 'step' },
  },
});

const hash = repoHash(sampleRepo.path);
const dataDir = path.join(orchestraHome(), 'repos', hash);
const dbPath = path.join(dataDir, 'orchestra.db');

console.log('Sample repo prepared at:', sampleRepo.path);
console.log('Repo hash:', hash);
console.log('Orchestra data dir:', dataDir);

const taskDescription =
  'Add clamp(val, min, max) function to src/math.js and unit tests in test/math.test.js';
const taskTitle = 'Add clamp function';

console.log('\nStarting orchestra run with 9router...');
console.log('Task title:', taskTitle);
console.log('Model override:', PLAN_PIN);

const child = spawn(
  process.execPath,
  [
    MAIN_CLI,
    'run',
    taskDescription,
    '--title',
    taskTitle,
    '--repo',
    sampleRepo.path,
    '--model',
    PLAN_PIN,
    '--mode',
    'step',
    '--yes',
  ],
  {
    env: process.env,
    stdio: 'inherit',
  },
);

child.on('close', (code) => {
  console.log(`\norchestra run finished with exit code: ${code}`);

  // Inspect sample repo git status
  console.log('\nMain repo git status:');
  console.log(sampleRepo.git(['status', '--porcelain']) || '(clean)');

  // Inspect branches
  console.log('\nBranches:');
  const branchesOutput = sampleRepo.git(['branch', '-a']) || '';
  console.log(branchesOutput);

  // Check for .claude files in branches
  const branches = branchesOutput
    .split('\n')
    .map((b) => b.replace(/^[*+ ]+/, '').trim())
    .filter((b) => b.startsWith('orchestra/'));

  console.log('\nChecking branches for unwanted .claude artifacts:');
  for (const branch of branches) {
    try {
      const files = sampleRepo.git(['ls-tree', '-r', '--name-only', branch]) || '';
      const claudeFiles = files.split('\n').filter((f) => f.includes('.claude'));
      if (claudeFiles.length > 0) {
        console.log(`  ❌ Branch ${branch} contains .claude files:`, claudeFiles);
      } else {
        console.log(`  ✅ Branch ${branch} clean (no .claude files)`);
      }
    } catch (err) {
      console.log(`  ⚠️ Could not inspect branch ${branch}:`, err.message);
    }
  }

  // Inspect runs in DB
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    console.log('\nDB Runs:');
    const runs = db
      .prepare('SELECT id, kind, agent_id, state, model, model_requested, model_source FROM runs')
      .all();
    for (const r of runs) {
      console.log(
        `  - Run ${r.id}: kind=${r.kind}, agent=${r.agent_id}, state=${r.state}, model=${r.model}, requested=${r.model_requested}, source=${r.model_source}`,
      );
    }
  } catch (err) {
    console.log('\nCould not inspect DB runs:', err.message);
  }

  console.log('\n--- Next Steps ---');
  console.log(
    `Inspect evidence at: node scripts/g1/evidence.mjs "${sampleRepo.path}" --planner 9router --agents 9router,claude`,
  );
});
