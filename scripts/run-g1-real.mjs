import { spawn } from 'node:child_process';
import path from 'node:path';
import { orchestraHome, repoHash } from '../packages/core/src/util/paths.ts';
import {
  MAIN_CLI,
  TASK_DESCRIPTION,
  TASK_MODE,
  TASK_TITLE,
  prepareSampleRepo,
  taskModelArgs,
} from './g1/task.mjs';

// 1. Set up fresh sample repo with config committed and trusted
const sampleRepo = prepareSampleRepo();
const hash = repoHash(sampleRepo.path);
const dataDir = path.join(orchestraHome(), 'repos', hash);

console.log('Sample repo prepared at:', sampleRepo.path);
console.log('Repo hash:', hash);
console.log('Orchestra data dir:', dataDir);

console.log('\nStarting orchestra run with real Claude and 9router...');
console.log('Model pins:', taskModelArgs().filter((a) => a !== '--model').join(' '));
console.log('Task title:', TASK_TITLE);

const child = spawn(
  process.execPath,
  [
    MAIN_CLI,
    'run',
    TASK_DESCRIPTION,
    '--title',
    TASK_TITLE,
    '--repo',
    sampleRepo.path,
    '--mode',
    TASK_MODE,
    ...taskModelArgs(),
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

  console.log('\nHeads in sample repo:');
  console.log(sampleRepo.git(['branch', '-a']));

  console.log('\n--- Evidence & Inspection ---');
  console.log('Sample repo path:', sampleRepo.path);
  console.log('Repo hash:', hash);
  console.log('Data directory:', dataDir);
  console.log(`To evaluate evidence, run:`);
  console.log(`  node scripts/g1/evidence.mjs "${sampleRepo.path}"`);

  // Intentionally NO cleanup: preserve sample repo and data for evidence inspection
  process.exit(code ?? 1);
});

