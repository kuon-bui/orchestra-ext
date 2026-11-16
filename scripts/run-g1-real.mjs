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

const use9router =
  process.argv.includes('--9router') ||
  process.argv.includes('--9router-only') ||
  process.env.G1_9ROUTER === '1';

const repoConfigOverrides = use9router
  ? {
      roles: {
        planner: '9router',
        implementers: ['9router'],
        reviewers: ['9router'],
      },
    }
  : {};

const taskDescription = use9router
  ? TASK_DESCRIPTION.replace(
      'preferredAgent: "claude"',
      'preferredAgent: "9router", preferredModel: "gcli/grok-4.6"',
    )
  : TASK_DESCRIPTION;

const modelArgs = use9router
  ? [
      '--model',
      'plan=9router:ds/deepseek-v4-pro',
      '--model',
      'integrate_fix=9router:ds/deepseek-v4.1-flash',
    ]
  : taskModelArgs();

// 1. Set up fresh sample repo with config committed and trusted
const sampleRepo = prepareSampleRepo({ config: repoConfigOverrides });
const hash = repoHash(sampleRepo.path);
const dataDir = path.join(orchestraHome(), 'repos', hash);

console.log('Sample repo prepared at:', sampleRepo.path);
console.log('Repo hash:', hash);
console.log('Orchestra data dir:', dataDir);

console.log(
  `\nStarting orchestra run with ${use9router ? '9router only' : 'real Claude and 9router'}...`,
);
console.log('Model pins:', modelArgs.filter((a) => a !== '--model').join(' '));
console.log('Task title:', TASK_TITLE);

const child = spawn(
  process.execPath,
  [
    MAIN_CLI,
    'run',
    taskDescription,
    '--title',
    TASK_TITLE,
    '--repo',
    sampleRepo.path,
    '--mode',
    TASK_MODE,
    ...modelArgs,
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
  const evidenceCmd = use9router
    ? `node scripts/g1/evidence.mjs "${sampleRepo.path}" --planner 9router --agents 9router,9router`
    : `node scripts/g1/evidence.mjs "${sampleRepo.path}"`;
  console.log(`To evaluate evidence, run:`);
  console.log(`  ${evidenceCmd}`);

  // Intentionally NO cleanup: preserve sample repo and data for evidence inspection
  process.exit(code ?? 1);
});

