import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { createOrchestraMcpServer } from '../src/mcp/server.ts';
import { TaskService } from '../src/orchestrator/task-service.ts';
import { RpcClient } from '../src/rpc/client.ts';
import { createRpcServer } from '../src/rpc/server.ts';
import type { RpcServer } from '../src/rpc/server.ts';
import { systemClock } from '../src/util/clock.ts';
import { createEventBus } from '../src/util/event-bus.ts';
import { createTestLogger } from '../src/util/log.ts';
import { repoDataDir } from '../src/util/paths.ts';
import { WorkspaceManager } from '../src/workspace/workspace-manager.ts';
import { createStoreFixture } from './helpers/store-fixture.ts';
import type { StoreFixture } from './helpers/store-fixture.ts';
import { createTempRepo } from './helpers/temp-repo.ts';
import type { TempRepo } from './helpers/temp-repo.ts';

let repo: TempRepo;
let fx: StoreFixture;
let rpcServer: RpcServer | undefined;
let rpcClient: RpcClient | undefined;
const TEST_TOKEN = 'test-secret-token-32-chars-long!!';

beforeEach(() => {
  repo = createTempRepo();
  fx = createStoreFixture();
});

afterEach(async () => {
  if (rpcClient) {
    await rpcClient.close().catch(() => {});
    rpcClient = undefined;
  }
  if (rpcServer) {
    await rpcServer.close().catch(() => {});
    rpcServer = undefined;
  }
  fx.cleanup();
  repo.cleanup();
});

function connectWs(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('MCP In-Process Integration with Real RPC Server', () => {
  it('runs complete task creation, status check, board reveal, and control flow', async () => {
    const bus = createEventBus();
    const logger = createTestLogger();
    const workspace = new WorkspaceManager({
      repoPath: repo.path,
      dataDir: repoDataDir(repo.path),
    });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    rpcServer = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      store: fx.store,
      bus,
      logger,
      taskService,
      workspace,
    });

    const ws = await connectWs(rpcServer.port);
    rpcClient = new RpcClient(ws);

    await rpcClient.call('hello', {
      token: TEST_TOKEN,
      clientName: 'mcp',
      clientVersion: '1.0.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const mcpServer = await createOrchestraMcpServer({
      repoPath: repo.path,
      client: rpcClient,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const mcpClient = new Client({ name: 'integration-mcp-client', version: '1.0.0' }, { capabilities: {} });
    await mcpClient.connect(clientTransport);

    // 1. listTools
    const toolsRes = await mcpClient.listTools();
    expect(toolsRes.tools.length).toBe(11);

    // 2. orchestra_create_task
    const createRes = await mcpClient.callTool({
      name: 'orchestra_create_task',
      arguments: {
        title: 'MCP Integration Task',
        description: 'Verify end-to-end MCP with real core',
        mode: 'step',
      },
    });
    if (createRes.isError) {
      throw new Error(`Tool error: ${JSON.stringify(createRes.content)}`);
    }
    expect(createRes.isError).toBeFalsy();
    const createText = (createRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(createText).toContain('Created task');
    const taskIdMatch = createText.match(/Created task (\S+)/);
    expect(taskIdMatch).toBeTruthy();
    const taskId = taskIdMatch![1]!;

    // 3. orchestra_get_status
    const statusRes = await mcpClient.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId },
    });
    expect(statusRes.isError).toBeFalsy();
    const statusText = (statusRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(statusText).toContain(`Task: ${taskId}`);
    expect(statusText).toContain('MCP Integration Task');

    // 4. orchestra_list_tasks
    const listRes = await mcpClient.callTool({
      name: 'orchestra_list_tasks',
      arguments: { limit: 10 },
    });
    expect(listRes.isError).toBeFalsy();
    const listText = (listRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(listText).toContain(taskId);

    // 5. orchestra_open_in_board - should catch NoIdeClient gracefully
    const boardRes = await mcpClient.callTool({
      name: 'orchestra_open_in_board',
      arguments: { taskId, view: 'board' },
    });
    expect(boardRes.isError).toBeFalsy();
    const boardText = (boardRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(boardText).toContain('Không có IDE client nào đang kết nối');

    // 6. orchestra_control - cancel the task
    const cancelRes = await mcpClient.callTool({
      name: 'orchestra_control',
      arguments: { taskId, action: 'cancel' },
    });
    expect(cancelRes.isError).toBeFalsy();
    const cancelText = (cancelRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(cancelText).toContain(`Task ${taskId} cancelled successfully`);

    // 7. Verify status is cancelled
    const finalStatusRes = await mcpClient.callTool({
      name: 'orchestra_get_status',
      arguments: { taskId },
    });
    const finalStatusText = (finalStatusRes.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(finalStatusText).toContain('State: cancelled');

    await mcpClient.close();
    await mcpServer.close();
  });
});
