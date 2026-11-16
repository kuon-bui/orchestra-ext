import { Client } from '../packages/core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../packages/core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import path from 'node:path';
import { orchestraHome, repoHash } from '../packages/core/src/util/paths.ts';
import {
  MAIN_CLI,
  TASK_DESCRIPTION,
  TASK_MODE,
  TASK_MODELS,
  TASK_TITLE,
  prepareSampleRepo,
} from './g1/task.mjs';

// 1. Prepare sample repo with config committed and trusted
const sampleRepo = prepareSampleRepo();
const hash = repoHash(sampleRepo.path);
const dataDir = path.join(orchestraHome(), 'repos', hash);

console.log('Sample repo prepared at:', sampleRepo.path);
console.log('Repo hash:', hash);
console.log('Orchestra data dir:', dataDir);

// 2. Connect to Orchestra MCP server over stdio
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [MAIN_CLI, 'mcp', '--repo', sampleRepo.path],
  env: process.env,
  stderr: 'inherit',
});

const client = new Client({ name: 'test-g1-mcp-client', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

try {
  // 1. List tools
  const tools = await client.listTools();
  console.log(`MCP server connected. Tools available: ${tools.tools.length}`);

  // 2. Create task using shared G1 task constants
  console.log(`\nCreating task "${TASK_TITLE}" (mode: ${TASK_MODE})...`);
  const createRes = await client.callTool({
    name: 'orchestra_create_task',
    arguments: {
      title: TASK_TITLE,
      description: TASK_DESCRIPTION,
      mode: TASK_MODE,
      models: TASK_MODELS,
    },
  });

  const createText = createRes.content?.[0]?.text ?? '';
  console.log('Task create response:', createText);

  // Robust taskId extraction: check structuredContent first, fallback to regex
  const taskId =
    createRes.structuredContent?.taskId ??
    createText.match(/(?:Created task|task)\s+([0-9A-Za-z_-]+)/i)?.[1];

  if (!taskId) {
    throw new Error(`Failed to parse taskId from create_task response: ${JSON.stringify(createRes)}`);
  }
  console.log('Tracking taskId:', taskId);

  // 3. Poll status until awaiting_user_review or final state (safety threshold: 60 minutes)
  console.log('Waiting for agents to plan, implement, review and integrate...');
  const startWait = Date.now();
  const maxWaitMs = 60 * 60 * 1000;
  let finalStateReached = false;
  let decidedKeepBranch = false;

  while (Date.now() - startWait < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 4000));
    const statusRes = await client.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId },
    });
    const statusText = statusRes.content?.[0]?.text ?? '';
    const stateMatch = statusText.match(/State:\s+(\w+)/i);
    const state = statusRes.structuredContent?.task?.state ?? (stateMatch ? stateMatch[1] : 'unknown');

    const elapsedSec = Math.floor((Date.now() - startWait) / 1000);
    process.stdout.write(`[${elapsedSec}s] Current state: ${state}...\r`);

    if (state === 'awaiting_user_review' && !decidedKeepBranch) {
      console.log(`\n\nTask reached state: awaiting_user_review!`);
      decidedKeepBranch = true;

      const resultRes = await client.callTool({
        name: 'orchestra_get_result',
        arguments: { taskId },
      });
      console.log('\n--- Task Result Summary ---');
      console.log(resultRes.content?.[0]?.text ?? '(no summary)');

      console.log('\nApplying review decision: keep_branch...');
      const decideRes = await client.callTool({
        name: 'orchestra_decide',
        arguments: { taskId, decision: 'keep_branch' },
      });
      console.log(decideRes.content?.[0]?.text ?? '(decided)');
      continue;
    }

    if (state === 'completed') {
      console.log(`\n\nTask successfully completed!`);
      finalStateReached = true;
      break;
    }

    if (state === 'failed' || state === 'cancelled') {
      console.log(`\n\nTask ended unexpectedly: ${state}`);
      finalStateReached = true;
      break;
    }
  }

  if (!finalStateReached && Date.now() - startWait >= maxWaitMs) {
    console.log(`\nSafety timeout (60 minutes) reached. Task is still running or awaiting review.`);
    console.log(`Preserving sample repo and data directory without cleanup for inspection.`);
  }

  // 4. Final status
  const finalStatus = await client.callTool({
    name: 'orchestra_get_status',
    arguments: { taskId },
  });
  console.log('\nFinal Task Status:');
  console.log(finalStatus.content?.[0]?.text ?? '(no status)');

  // 5. Inspect git status in sample repo
  console.log('\nMain repo working tree status:');
  console.log(sampleRepo.git(['status', '--porcelain']) || '(clean)');

  console.log('\nHeads in sample repo:');
  console.log(sampleRepo.git(['branch', '-a']));

  console.log('\n--- Evidence & Inspection ---');
  console.log('Sample repo path:', sampleRepo.path);
  console.log('Repo hash:', hash);
  console.log('Data directory:', dataDir);
  console.log(`To evaluate evidence, run:`);
  console.log(`  node scripts/g1/evidence.mjs "${sampleRepo.path}"`);
} finally {
  await client.close();
  // Intentionally NO cleanup: preserve sample repo and data for evidence inspection
}

