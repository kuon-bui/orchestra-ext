import { Client } from '../packages/core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../packages/core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSampleRepo } from '../e2e/helpers/make-sample-repo.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const mainCli = path.join(root, 'packages', 'core', 'src', 'cli', 'main.ts');

// 1. Set up temp CODEX_HOME
const codexHome = path.join(os.tmpdir(), `orchestra-codex-mcp-${Date.now()}`);
mkdirSync(codexHome, { recursive: true });
const userAuthJson = path.join(os.homedir(), '.codex', 'auth.json');
if (existsSync(userAuthJson)) {
  copyFileSync(userAuthJson, path.join(codexHome, 'auth.json'));
}
writeFileSync(path.join(codexHome, 'config.toml'), '');

// 2. Set up fresh sample repo
const sampleRepo = makeSampleRepo();
console.log('Sample repo created at:', sampleRepo.path);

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
    allowCommands: ['node *', 'npm *', 'git *', 'pwsh *', 'powershell *', 'cmd *'],
    network: 'deny',
  },
  git: {
    keepBranches: false,
  },
};
writeFileSync(path.join(orchestraDir, 'orchestra.config.json'), JSON.stringify(config, null, 2));

console.log('Starting stdio MCP client to drive Orchestra core...');
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [mainCli, 'mcp', '--repo', sampleRepo.path],
  env: {
    ...process.env,
    CODEX_HOME: codexHome,
  },
  stderr: 'inherit',
});

const client = new Client({ name: 'g1-verification-client', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

try {
  // 1. List tools
  const tools = await client.listTools();
  console.log(`MCP server connected. Tools available: ${tools.tools.length}`);

  // 2. Create task
  const createRes = await client.callTool({
    name: 'orchestra_create_task',
    arguments: {
      title: 'Add divide function in src/math.js and test in test/math.test.js',
      description: 'Implement divide function returning a / b and add unit test',
      mode: 'auto',
    },
  });
  console.log('Task create response:', createRes.content[0]?.text);
  const taskIdMatch = createRes.content[0]?.text.match(/task ([A-Z0-9]+)/i);
  const taskId = taskIdMatch[1];
  console.log('Tracking taskId:', taskId);

  // 3. Poll status until awaiting_user_review or completed
  console.log('Waiting for agents to plan, implement, review and integrate...');
  let statusText = '';
  const startWait = Date.now();
  while (Date.now() - startWait < 180_000) {
    await new Promise((r) => setTimeout(r, 4000));
    const statusRes = await client.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId },
    });
    statusText = statusRes.content[0]?.text ?? '';
    const stateMatch = statusText.match(/State: (\w+)/);
    const state = stateMatch ? stateMatch[1] : 'unknown';
    process.stdout.write(`Current state: ${state}...\r`);
    if (state === 'awaiting_user_review' || state === 'completed') {
      console.log(`\nTask reached state: ${state}!`);
      break;
    }
    if (state === 'failed' || state === 'cancelled') {
      console.log(`\nTask ended unexpectedly: ${state}`);
      break;
    }
  }

  // 4. If awaiting_user_review, inspect result and decide keep_branch
  const resultRes = await client.callTool({
    name: 'orchestra_get_result',
    arguments: { taskId },
  });
  console.log('\n--- Task Result Summary ---');
  console.log(resultRes.content[0]?.text);

  console.log('\nApplying review decision: keep_branch...');
  const decideRes = await client.callTool({
    name: 'orchestra_decide',
    arguments: { taskId, decision: 'keep_branch' },
  });
  console.log(decideRes.content[0]?.text);

  // 5. Final status
  const finalStatus = await client.callTool({
    name: 'orchestra_get_status',
    arguments: { taskId },
  });
  console.log('\nFinal Task Status:');
  console.log(finalStatus.content[0]?.text);

  // Check git status in sample repo
  console.log('\nMain repo working tree status:');
  console.log(sampleRepo.git(['status', '--porcelain']) || '(clean)');
} finally {
  await client.close();
  try {
    rmSync(codexHome, { recursive: true, force: true });
    sampleRepo.cleanup();
  } catch {
    // ignore
  }
}
