import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSampleRepo } from '../e2e/helpers/make-sample-repo.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const mainCli = path.join(root, 'packages', 'core', 'src', 'cli', 'main.ts');

// 1. Set up temp CODEX_HOME so codex uses supported ChatGPT model
const codexHome = path.join(os.tmpdir(), `orchestra-codex-g1-${Date.now()}`);
mkdirSync(codexHome, { recursive: true });
const userAuthJson = path.join(os.homedir(), '.codex', 'auth.json');
if (existsSync(userAuthJson)) {
  copyFileSync(userAuthJson, path.join(codexHome, 'auth.json'));
}
// Clean config so it defaults to ChatGPT standard model
writeFileSync(path.join(codexHome, 'config.toml'), '');

// 2. Set up fresh sample repo
const sampleRepo = makeSampleRepo();
console.log('Sample repo created at:', sampleRepo.path);

// Configure orchestra.config.json (agents omitted so builtinAgents with resolveBundledBin is used)
const orchestraDir = path.join(sampleRepo.path, '.orchestra');
mkdirSync(orchestraDir, { recursive: true });
const config = {
  version: 1,
  roles: {
    planner: 'claude',
    implementers: ['claude', 'codex'],
    reviewers: ['claude', 'codex'],
  },
  orchestration: {
    mode: 'auto',
    maxParallelRuns: 2,
    maxReviewRounds: 2,
    maxIntegrationFixes: 1,
    requireDifferentReviewer: true,
  },
  verify: ['node --test'],
  permissions: {
    defaultMode: 'allow_listed',
    allowCommands: [
      'node *',
      'npm *',
      'git *',
      'pwsh *',
      'powershell *',
      'cmd *',
    ],
    network: 'deny',
  },
  git: {
    keepBranches: false,
  },
};
writeFileSync(path.join(orchestraDir, 'orchestra.config.json'), JSON.stringify(config, null, 2));

console.log('Starting orchestra run with real Claude and Codex...');
const child = spawn(
  process.execPath,
  [
    mainCli,
    'run',
    'Add multiply function to src/math.js and tests in test/math.test.js',
    '--repo',
    sampleRepo.path,
    '--mode',
    'auto',
    '--yes',
  ],
  {
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
    },
    stdio: 'inherit',
  },
);

child.on('close', (code) => {
  console.log(`\norchestra run finished with exit code: ${code}`);

  // Inspect sample repo git status
  console.log('Main repo git status:');
  console.log(sampleRepo.git(['status', '--porcelain']) || '(clean)');

  console.log('Heads in sample repo:');
  console.log(sampleRepo.git(['branch', '-a']));

  // Cleanup
  try {
    rmSync(codexHome, { recursive: true, force: true });
    sampleRepo.cleanup();
  } catch {
    // ignore
  }

  process.exit(code ?? 1);
});
