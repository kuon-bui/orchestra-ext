import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInfo, ConfigV1, CoreEvent, PlanForecast } from '@orchestra/protocol';
import { PROTOCOL_VERSION, ErrorCodes } from '@orchestra/protocol';
import type { AgentRegistry } from '../agents/registry.ts';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { systemClock } from '../util/clock.ts';
import type { Engine } from '../orchestrator/engine.ts';
import { ModelSelector } from '../orchestrator/model-selector.ts';
import { TaskService } from '../orchestrator/task-service.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { repoDataDir } from '../util/paths.ts';
import { createRpcServer } from './server.ts';
import type { RpcServer } from './server.ts';

let repo: TempRepo;
let fx: StoreFixture;
let server: RpcServer | undefined;
const TEST_TOKEN = 'test-secret-token-32-chars-long!!';

beforeEach(() => {
  repo = createTempRepo();
  fx = createStoreFixture();
});

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
  fx.cleanup();
  repo.cleanup();
});

function connectWs(port: number, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function callRpc<T = unknown>(ws: WebSocket, id: number, method: string, params: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer) => {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.id === id) {
        ws.off('message', onMessage);
        if (msg.error) reject(msg.error);
        else resolve(msg.result as T);
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

describe('RpcServer', () => {
  it('rejects connection upgrade when Origin header is present', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    await expect(connectWs(server.port, { Origin: 'http://evil.com' })).rejects.toThrow();
  });

  it('closes connection with Unauthorized when calling methods before hello', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });

    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} }));
    const closed = await closePromise;
    expect(closed.code).toBe(4001); // Unauthorized close code
  });

  it('closes connection when hello has invalid token', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await expect(
      callRpc(ws, 1, 'hello', {
        token: 'wrong-token',
        clientName: 'test',
        clientVersion: '1.0',
        protocolVersion: PROTOCOL_VERSION,
        workspaceRoot: repo.path,
      }),
    ).rejects.toMatchObject({
      code: ErrorCodes.Unauthorized,
    });
  });

  it('authenticates with hello and dispatches methods', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    const helloRes = await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'test-cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    expect(helloRes).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: expect.any(Array),
    });

    // task.create
    const createRes = await callRpc<{ taskId: string }>(ws, 2, 'task.create', {
      title: 'RPC Task',
      description: 'Created via RPC',
      mode: 'auto',
    });
    expect(createRes).toHaveProperty('taskId');

    // task.get
    const getRes = await callRpc<{ task: { title: string } }>(ws, 3, 'task.get', {
      taskId: createRes.taskId,
    });
    expect(getRes.task.title).toBe('RPC Task');
  });

  it('records client provenance on task.create and emits in task.created event', async () => {
    const bus = createEventBus();
    const events: CoreEvent[] = [];
    bus.on('*', (e) => events.push(e));
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'Antigravity IDE',
      clientVersion: '1.0',
      clientKind: 'ide',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const createRes = await callRpc<{ taskId: string }>(ws, 2, 'task.create', {
      title: 'Provenance Task',
      description: 'Created with provenance',
      mode: 'auto',
    });

    const taskRow = fx.store.tasks.get(createRes.taskId)!;
    expect(taskRow.createdByKind).toBe('ide');
    expect(taskRow.createdByName).toBe('Antigravity IDE');

    const createdEvent = events.find((e) => e.type === 'task.created');
    expect(createdEvent?.payload).toMatchObject({
      clientKind: 'ide',
      clientName: 'Antigravity IDE',
    });
  });

  it('defaults client provenance when hello omits clientKind and clientName', async () => {
    const bus = createEventBus();
    const events: CoreEvent[] = [];
    bus.on('*', (e) => events.push(e));
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const createRes = await callRpc<{ taskId: string }>(ws, 2, 'task.create', {
      title: 'Legacy Hello Task',
      description: 'Created with minimal hello',
      mode: 'auto',
    });

    const dbRow = fx.store.db.sqlite
      .prepare('SELECT created_by_kind, created_by_name FROM tasks WHERE id = ?')
      .get(createRes.taskId) as Record<string, unknown>;
    expect(dbRow.created_by_kind).toBe('ide');
    expect(dbRow.created_by_name).toBeNull();

    const taskRow = fx.store.tasks.get(createRes.taskId)!;
    expect(taskRow.createdByKind).toBe('ide');
    expect(taskRow.createdByName ?? null).toBeNull();

    const createdEvent = events.find((e) => e.type === 'task.created');
    expect(createdEvent?.payload).toHaveProperty('clientKind', 'ide');
    expect((createdEvent?.payload as Record<string, unknown>).clientName).toBeUndefined();
  });

  it('records client provenance on review.decide keep_branch in task.state_changed event', async () => {
    const bus = createEventBus();
    const events: CoreEvent[] = [];
    bus.on('*', (e) => events.push(e));
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });

    const taskId = fx.taskId;
    fx.store.tasks.update(taskId, { state: 'awaiting_user_review' });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'Antigravity IDE',
      clientVersion: '1.0',
      clientKind: 'ide',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    await callRpc(ws, 2, 'review.decide', {
      taskId,
      decision: 'keep_branch',
    });

    const stateEvent = events.find((e) => e.type === 'task.state_changed' && (e.payload as { to?: string }).to === 'completed');
    expect(stateEvent?.payload).toMatchObject({
      to: 'completed',
      decidedBy: {
        clientKind: 'ide',
        clientName: 'Antigravity IDE',
      },
    });
  });

  it('task.create with models returns InvalidParams for an ambiguous model', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const agent = (id: string) => ({
      id,
      transport: 'acp' as const,
      command: id,
      roles: ['planner' as const, 'implementer' as const, 'reviewer' as const],
      maxConcurrent: 1,
    });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
      modelPins: () => ({
        agents: (id) => (id === 'a' || id === 'b' ? agent(id) : undefined),
        ids: () => ['a', 'b'],
        models: () => ['ds/deepseek-v4-flash'],
        requireDifferentReviewer: true,
      }),
    });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    const base = { title: 'T', description: 'D', mode: 'auto' };

    const before = fx.store.tasks.list().length;
    await expect(
      callRpc(ws, 2, 'task.create', { ...base, models: { implement: { model: 'ds/deepseek-v4-flash' } } }),
    ).rejects.toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: 'model "ds/deepseek-v4-flash" is offered by a, b: write <agent>:<model>',
    });
    expect(fx.store.tasks.list()).toHaveLength(before);

    const { taskId } = await callRpc<{ taskId: string }>(ws, 3, 'task.create', {
      ...base,
      models: { implement: { agent: 'b', model: 'ds/deepseek-v4-flash' } },
    });
    const got = await callRpc<{ task: { models?: unknown } }>(ws, 4, 'task.get', { taskId });
    expect(got.task.models).toEqual({ implement: { agent: 'b', model: 'ds/deepseek-v4-flash' } });
  });

  it('subscribes to events, replaying missed events from sinceSeq', async () => {
    const bus = createEventBus();
    const publisher = createEventPublisher(fx.store, bus);

    // Append some past events
    publisher.transact((append) => {
      append({
        taskId: fx.taskId,
        type: 'task.created',
        ts: 1000,
        payload: { title: 'Old 1' },
      });
      append({
        taskId: fx.taskId,
        type: 'task.state_changed',
        ts: 1001,
        payload: { from: 'draft', to: 'planning' },
      });
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'test-cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const receivedEvents: CoreEvent[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.method === 'event') {
        receivedEvents.push(msg.params as CoreEvent);
      }
    });

    // Subscribe with sinceSeq: 0 to get all past events
    const subRes = await callRpc(ws, 2, 'events.subscribe', {
      taskId: fx.taskId,
      sinceSeq: 0,
    });
    expect(subRes).toHaveProperty('subscriptionId');

    // Past events should have arrived:
    expect(receivedEvents.map((e) => e.type)).toContain('task.created');
    expect(receivedEvents.map((e) => e.type)).toContain('task.state_changed');

    // Emit a live event:
    publisher.transact((append) => {
      append({
        taskId: fx.taskId,
        type: 'budget.warning',
        ts: 1002,
        payload: { percent: 85 },
      });
    });

    await vi.waitFor(() => {
      expect(receivedEvents.map((e) => e.type)).toContain('budget.warning');
    });
  });

  it('events.subscribe answers with the last seq, so a client can tell replayed history from live events (P2.19 R1)', async () => {
    const bus = createEventBus();
    const publisher = createEventPublisher(fx.store, bus);
    publisher.transact((append) => {
      append({ taskId: fx.taskId, type: 'budget.warning', ts: 1000, payload: { message: 'old' } });
      append({ taskId: null, type: 'agent.health_changed', ts: 1001, payload: { agentId: 'a', health: {} } });
    });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'test-cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    const received: CoreEvent[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.method === 'event') received.push(msg.params as CoreEvent);
    });

    const res = (await callRpc(ws, 2, 'events.subscribe', { sinceSeq: 0 })) as { lastSeq?: number };
    const lastSeq = fx.store.events.lastSeq();
    expect(res.lastSeq).toBe(lastSeq);
    // Every replayed event is at or below it.
    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(received.every((e) => e.seq <= lastSeq)).toBe(true);
    expect(received.at(-1)?.seq).toBe(lastSeq);

    // A live event comes after it.
    publisher.transact((append) => {
      append({ taskId: fx.taskId, type: 'budget.warning', ts: 1002, payload: { message: 'new' } });
    });
    await vi.waitFor(() => expect(received.at(-1)?.ts).toBe(1002));
    expect(received.at(-1)!.seq).toBeGreaterThan(lastSeq);
  });

  it('rejects ui.reveal with NoIdeClient if no IDE client is connected', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli', // NOT an IDE client
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    await expect(
      callRpc(ws, 2, 'ui.reveal', {
        taskId: fx.taskId,
      }),
    ).rejects.toMatchObject({
      code: ErrorCodes.NoIdeClient,
    });
  });

  it.each([
    ['cli', 'cli'],
    ['cli-run', 'cli'],
    ['cli-decide', 'cli'],
    ['mcp', 'cli'],
    ['probe', 'probe'],
    ['Visual Studio Code', 'ide'],
  ])('a hello without clientKind from %s is recorded as %s (P2.18)', async (clientName, kind) => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({ store: fx.store, bus, clock: systemClock, workspace });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName,
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    const { taskId } = await callRpc<{ taskId: string }>(ws, 2, 'task.create', {
      title: 'Kind',
      description: 'd',
      mode: 'auto',
    });
    expect(fx.store.tasks.get(taskId)?.createdByKind).toBe(kind);
    ws.close();
  });

  it('plan.approve over RPC stores the connection client kind and name (P3.3)', async () => {
    const bus = createEventBus();
    const events: CoreEvent[] = [];
    bus.on('*', (e) => events.push(e));
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({ store: fx.store, bus, clock: systemClock, workspace });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      workspace,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'Visual Studio Code',
      clientKind: 'ide',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    const { taskId } = await callRpc<{ taskId: string }>(ws, 2, 'task.create', {
      title: 'Approve',
      description: 'd',
      mode: 'auto',
    });
    await taskService.transitionTask(taskId, 'planning');
    await taskService.savePlan(
      taskId,
      {
        summary: 'plan',
        subtasks: [
          { key: 'S1', title: 'Sub 1', description: 'do it', paths: ['src/a.ts'], acceptance: ['done'], dependsOn: [] },
        ],
      },
      'planner',
    );
    await taskService.transitionTask(taskId, 'awaiting_plan_approval');

    await callRpc(ws, 3, 'plan.approve', { taskId, version: 1 });

    const plan = fx.store.plans.listByTask(taskId)[0];
    expect(plan?.approvedByKind).toBe('ide');
    expect(plan?.approvedByName).toBe('Visual Studio Code');
    const approved = events.find((e) => e.type === 'plan.approved');
    expect(approved?.payload).toMatchObject({ clientKind: 'ide', clientName: 'Visual Studio Code' });
    ws.close();
  });

  it('chatHosts.preview and apply round-trip over RPC (P3.4)', async () => {
    const shimRoot = mkdtempSync(path.join(os.tmpdir(), 'orchestra-rpc-shim-'));
    try {
      const dir = path.join(shimRoot, 'bin');
      writeFileSync(path.join(repo.path, 'CLAUDE.md'), '# Claude\n');
      server = await createRpcServer({
        repoPath: repo.path,
        token: TEST_TOKEN,
        port: 0,
        store: fx.store,
        bus: createEventBus(),
        logger: createTestLogger(),
        shim: { dir, isSea: () => false, mainPath: path.join(shimRoot, 'main.ts'), env: { PATH: dir } },
      });
      const ws = await connectWs(server.port);
      await callRpc(ws, 1, 'hello', {
        token: TEST_TOKEN,
        clientName: 'Visual Studio Code',
        clientKind: 'ide',
        clientVersion: '1.0',
        protocolVersion: PROTOCOL_VERSION,
        workspaceRoot: repo.path,
      });

      const preview = await callRpc<{
        files: { path: string; beforeHash: string; changed: boolean }[];
        shim: { path: string; onPath: boolean };
      }>(ws, 2, 'chatHosts.preview', { scope: 'project', hosts: ['claude-code', 'codex'] });
      expect(preview.files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'CLAUDE.md']);
      expect(preview.shim).toEqual({ path: path.join(dir, process.platform === 'win32' ? 'orchestra.cmd' : 'orchestra'), onPath: true });
      expect(existsSync(path.join(repo.path, '.mcp.json'))).toBe(false);

      const applied = await callRpc<{ written: string[]; shim: { status: string } }>(ws, 3, 'chatHosts.apply', {
        scope: 'project',
        hosts: ['claude-code', 'codex'],
        expected: preview.files.map((f) => ({ path: f.path, beforeHash: f.beforeHash })),
      });
      expect(applied.written.sort()).toEqual(['.mcp.json', 'CLAUDE.md']);
      expect(applied.shim.status).toBe('script');
      expect(JSON.parse(readFileSync(path.join(repo.path, '.mcp.json'), 'utf8')).mcpServers.orchestra).toEqual({
        command: 'orchestra',
        args: ['mcp'],
      });

      // Stale expectations are refused with VersionConflict.
      await expect(
        callRpc(ws, 4, 'chatHosts.apply', { scope: 'project', hosts: ['claude-code'], disconnect: true, expected: preview.files }),
      ).rejects.toMatchObject({ code: ErrorCodes.VersionConflict });
      // Bad scope or host is InvalidParams.
      await expect(
        callRpc(ws, 5, 'chatHosts.preview', { scope: 'user', hosts: ['claude-code'] }),
      ).rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
      ws.close();
    } finally {
      rmSync(shimRoot, { recursive: true, force: true });
    }
  });

  it('validates clientKind and ignores invalid strings', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    // Send invalid clientKind
    const helloRes = await callRpc<{ coreVersion: string }>(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientKind: 'fake_ide_kind',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    expect(helloRes.coreVersion).toBeTruthy();

    // ui.reveal should fail with NoIdeClient because clientKind fell back to 'cli'
    await expect(
      callRpc(ws, 2, 'ui.reveal', {
        taskId: fx.taskId,
      }),
    ).rejects.toMatchObject({
      code: ErrorCodes.NoIdeClient,
    });
  });

  it('triggers idle shutdown after timeout with no clients and no active runs', async () => {
    let shutdownCalled = false;
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
      idleTimeoutMs: 50,
      onIdleShutdown: () => {
        shutdownCalled = true;
      },
    });

    // Connect a client
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    // Disconnect
    ws.close();

    await vi.waitFor(() => expect(shutdownCalled).toBe(true), { timeout: 1000 });
  });

  it('plan.update returns { version: number } and enforces baseVersion concurrency', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const planBody = {
      summary: 'test plan',
      subtasks: [
        {
          key: 'S1',
          title: 'Sub 1',
          description: 'do it',
          paths: ['src/a.ts'],
          acceptance: ['done'],
          dependsOn: [],
        },
      ],
    };

    // Save initial plan v1
    await taskService.savePlan(fx.taskId, planBody, 'planner');

    // Update with correct baseVersion (1)
    const updateRes = await callRpc<{ version: number }>(ws, 2, 'plan.update', {
      taskId: fx.taskId,
      baseVersion: 1,
      body: planBody,
    });
    expect(updateRes).toEqual({ version: 2 });
    expect(typeof updateRes.version).toBe('number');

    // Stale baseVersion (still 1 instead of 2) -> VersionConflict (-32006)
    await expect(
      callRpc(ws, 3, 'plan.update', {
        taskId: fx.taskId,
        baseVersion: 1,
        body: planBody,
      }),
    ).rejects.toMatchObject({
      code: ErrorCodes.VersionConflict,
    });
  });

  it('config.reload invokes configService.reload() and returns fresh config', async () => {
    let reloadCalled = false;
    const makeLoaded = (reloaded = false) => ({
      config: {
        version: 1,
        ...(reloaded ? { git: { branchPrefix: 'reloaded/' } } : {}),
      } as ConfigV1,
      errors: [],
      warnings: [],
      sources: ['test'],
      untrustedAgents: [],
      untrustedVerify: false,
    });
    const configService = {
      get: () => makeLoaded(false),
      reload: () => {
        reloadCalled = true;
        return makeLoaded(true);
      },
    };

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      configService,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const res = await callRpc<{ config: ConfigV1 }>(ws, 2, 'config.reload', {});
    expect(reloadCalled).toBe(true);
    expect(res.config.git?.branchPrefix).toBe('reloaded/');
  });

  it('does not shut down when a run is active in store even without connected clients', async () => {
    let shutdownCalled = false;
    const bus = createEventBus();
    const runId = fx.insertRun(); // Active run: state = 'running'

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      logger: createTestLogger(),
      idleTimeoutMs: 50,
      onIdleShutdown: () => {
        shutdownCalled = true;
      },
    });

    // Connect and disconnect a client
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    ws.close();

    // Wait past idle timeout: should NOT shut down because runId is still running
    await new Promise((r) => setTimeout(r, 120));
    expect(shutdownCalled).toBe(false);

    // End run
    fx.store.runs.update(runId, { state: 'succeeded' });
    bus.emit({
      seq: 1,
      taskId: fx.taskId,
      runId,
      type: 'run.ended',
      ts: Date.now(),
      payload: { state: 'succeeded' },
    });

    // Now idle timeout triggers shutdown
    await vi.waitFor(() => expect(shutdownCalled).toBe(true), { timeout: 1000 });
  });

  it('handles null, primitive, and array JSON payloads safely without crashing (C0)', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);

    const nextMessage = (): Promise<{ error?: { code: number; message: string } }> =>
      new Promise((resolve) => {
        ws.once('message', (data) => resolve(JSON.parse(data.toString('utf8'))));
      });

    // Send JSON "null"
    ws.send('null');
    const res1 = await nextMessage();
    expect(res1.error).toMatchObject({ code: -32600 });

    // Send JSON "123"
    ws.send('123');
    const res2 = await nextMessage();
    expect(res2.error).toMatchObject({ code: -32600 });

    // Send JSON "[]"
    ws.send('[]');
    const res3 = await nextMessage();
    expect(res3.error).toMatchObject({ code: -32600 });
  });

  it('closes connection if hello is not authenticated within auth timeout', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
      authTimeoutMs: 150,
    });

    const ws = await connectWs(server.port);
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });

    const closed = await closePromise;
    expect(closed.code).toBe(4001);
  });

  it('rejects plan.update when baseVersion is missing or not a number', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    await expect(
      callRpc(ws, 2, 'plan.update', {
        taskId: fx.taskId,
        body: { summary: 's', subtasks: [] },
      }),
    ).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('rejects file.readAtRef when ref starts with a dash', async () => {
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      workspace,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    await expect(
      callRpc(ws, 2, 'file.readAtRef', {
        ref: '--output=evil',
        path: 'src/index.ts',
      }),
    ).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('agents.list includes models with tier and provider for an agent with modelTiers, and models without tier for one without', async () => {
    const mockRegistry = {
      ids: () => ['custom-tiers', 'custom-no-tiers'],
      config: (id: string) => {
        if (id === 'custom-tiers') {
          return {
            id,
            transport: 'acp',
            roles: ['planner'],
            modelTiers: { 'cx/gpt-6-luna': { tier: 'quality', provider: 'openai' } },
          };
        }
        return { id, transport: 'acp', roles: ['implementer'] };
      },
      cachedHealth: () => ({
        ready: true,
        installed: true,
        authenticated: true,
        models: ['cx/gpt-6-luna', 'ds/deepseek-v4-flash'],
      }),
      listAgents: async () => [
        {
          id: 'custom-tiers',
          transport: 'acp',
          roles: ['planner'],
          health: { ready: true, installed: true, authenticated: true, models: ['cx/gpt-6-luna', 'ds/deepseek-v4-flash'] },
          models: [
            { id: 'cx/gpt-6-luna', tier: 'quality', provider: 'openai' },
            { id: 'ds/deepseek-v4-flash', tier: 'balanced', provider: 'deepseek' },
          ],
        },
        {
          id: 'custom-no-tiers',
          transport: 'acp',
          roles: ['implementer'],
          health: { ready: true, installed: true, authenticated: true, models: ['cx/gpt-6-luna'] },
          models: [
            { id: 'cx/gpt-6-luna', provider: 'openai' },
          ],
        },
      ],
    } as unknown as AgentRegistry;

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      registry: mockRegistry,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const res = await callRpc<AgentInfo[]>(ws, 2, 'agents.list', {});
    expect(res).toHaveLength(2);
    const withTiers = res.find((a) => a.id === 'custom-tiers');
    expect(withTiers?.models).toEqual([
      { id: 'cx/gpt-6-luna', tier: 'quality', provider: 'openai' },
      { id: 'ds/deepseek-v4-flash', tier: 'balanced', provider: 'deepseek' },
    ]);
    const withoutTiers = res.find((a) => a.id === 'custom-no-tiers');
    expect(withoutTiers?.models).toEqual([
      { id: 'cx/gpt-6-luna', provider: 'openai' },
    ]);
  });

  it('agents.check re-checks that one agent in check mode (the explicit check may start a download, P2.18)', async () => {
    const calls: unknown[][] = [];
    const mockRegistry = {
      refreshHealth: async (...args: unknown[]) => {
        calls.push(args);
      },
      ensureHealth: async () => {
        throw new Error('agents.check must not only read the cache');
      },
      cachedHealth: () => ({ ready: false, installed: false, authenticated: 'unknown', detail: 'Downloading Claude Code… 0%' }),
    } as unknown as AgentRegistry;
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      registry: mockRegistry,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    const res = await callRpc<{ detail?: string }>(ws, 2, 'agents.check', { agentId: 'claude' });
    expect(calls).toEqual([[['claude'], 'check']]);
    expect(res.detail).toBe('Downloading Claude Code… 0%');
  });

  it('plan.forecast returns the pinned model for each subtask', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });
    fx.store.tasks.update(fx.taskId, {
      models: { implement: { agent: 'custom', model: 'pin-model' } },
    });
    await taskService.savePlan(
      fx.taskId,
      {
        summary: 'test plan',
        subtasks: [
          {
            key: 'S1',
            title: 'Subtask 1',
            description: 'd',
            paths: [],
            acceptance: [],
            dependsOn: [],
          },
        ],
      },
      'planner',
    );

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const res = await callRpc<PlanForecast[]>(ws, 2, 'plan.forecast', {
      taskId: fx.taskId,
      version: 1,
    });
    expect(res).toBeInstanceOf(Array);
    expect(res.length).toBeGreaterThanOrEqual(1);
    for (const fc of res) {
      expect(fc).toMatchObject({
        model: 'pin-model',
        modelSource: 'task',
      });
    }
  });

  it('plan.forecast uses the engine selector cooldowns', async () => {
    const bus = createEventBus();
    const workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace,
    });
    const mockRegistry = {
      ids: () => ['router'],
      config: (id: string) =>
        id === 'router'
          ? {
              id: 'router',
              transport: 'acp' as const,
              command: 'agent',
              roles: ['implementer' as const],
              maxConcurrent: 1,
              modelTiers: { a: { tier: 'fast' as const } },
              modelByKind: { implement: 'a' },
            }
          : undefined,
      models: (id: string) => (id === 'router' ? ['a'] : undefined),
    } as unknown as AgentRegistry;
    const selector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
    selector.coolDown('router', 'a');

    await taskService.savePlan(
      fx.taskId,
      {
        summary: 'test plan',
        subtasks: [
          {
            key: 'S1',
            title: 'Subtask 1',
            description: 'd',
            paths: [],
            acceptance: [],
            dependsOn: [],
            preferredModel: 'x',
          },
        ],
      },
      'planner',
    );

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      registry: mockRegistry,
      engine: { selector } as unknown as Engine,
      logger: createTestLogger(),
    });

    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    const res = await callRpc<PlanForecast[]>(ws, 2, 'plan.forecast', {
      taskId: fx.taskId,
      version: 1,
    });
    expect(res).toEqual([
      {
        key: 'S1',
        complexity: 'medium',
        tier: null,
        modelSource: 'default',
      },
    ]);
  });
  it('task.continue hands clearModels to the engine', async () => {
    const bus = createEventBus();
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace: new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) }),
    });
    const continueTask = vi.fn<Engine['continueTask']>(async () => {});
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      engine: { continueTask } as unknown as Engine,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });

    await callRpc(ws, 2, 'task.continue', { taskId: fx.taskId, clearModels: ['review', 'fix'] });
    await callRpc(ws, 3, 'task.continue', { taskId: fx.taskId });
    expect(continueTask).toHaveBeenCalledTimes(2);
    expect(continueTask).toHaveBeenNthCalledWith(
      1,
      fx.taskId,
      expect.objectContaining({ clearModels: ['review', 'fix'] }),
    );
    expect(continueTask.mock.calls[1]![1]).not.toHaveProperty('clearModels');
  });

  async function eventsServer(): Promise<WebSocket> {
    const bus = createEventBus();
    const taskService = new TaskService({
      store: fx.store,
      bus,
      clock: systemClock,
      workspace: new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) }),
    });
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      taskService,
      logger: createTestLogger(),
    });
    const ws = await connectWs(server.port);
    await callRpc(ws, 1, 'hello', {
      token: TEST_TOKEN,
      clientName: 'test-cli',
      clientVersion: '1.0',
      protocolVersion: PROTOCOL_VERSION,
      workspaceRoot: repo.path,
    });
    return ws;
  }

  it("task.events pages through a task's events", async () => {
    const ws = await eventsServer();
    const publisher = createEventPublisher(fx.store, createEventBus());
    publisher.transact((append) => {
      for (let i = 0; i < 1200; i++) {
        append({ taskId: fx.taskId, type: 'run.output', ts: i, payload: { kind: 'usage', inputTokens: i } });
      }
    });
    // Another task's events must not show up.
    publisher.transact((append) => {
      append({ taskId: 'other-task', type: 'task.created', ts: 1, payload: {} });
    });

    type Page = { events: CoreEvent[]; nextSeq: number | null };
    const seen: number[] = [];
    let afterSeq: number | undefined;
    const sizes: number[] = [];
    for (let id = 10; ; id++) {
      const page: Page = await callRpc<Page>(ws, id, 'task.events', { taskId: fx.taskId, afterSeq, limit: 500 });
      sizes.push(page.events.length);
      seen.push(...page.events.map((e) => e.seq));
      expect(page.events.every((e) => e.taskId === fx.taskId)).toBe(true);
      if (page.nextSeq === null) break;
      expect(page.nextSeq).toBe(page.events.at(-1)!.seq);
      afterSeq = page.nextSeq;
    }
    expect(sizes).toEqual([500, 500, 200]);
    expect(seen).toHaveLength(1200);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it('task.events clamps limit to 2000 and defaults it to 500', async () => {
    const ws = await eventsServer();
    createEventPublisher(fx.store, createEventBus()).transact((append) => {
      for (let i = 0; i < 2100; i++) append({ taskId: fx.taskId, type: 'run.output', ts: i, payload: null });
    });
    const dflt = await callRpc<{ events: CoreEvent[]; nextSeq: number | null }>(ws, 2, 'task.events', {
      taskId: fx.taskId,
    });
    expect(dflt.events).toHaveLength(500);
    const big = await callRpc<{ events: CoreEvent[]; nextSeq: number | null }>(ws, 3, 'task.events', {
      taskId: fx.taskId,
      limit: 100000,
    });
    expect(big.events).toHaveLength(2000);
    expect(big.nextSeq).not.toBeNull();
  });

  it('task.events answers NotFound for an unknown task', async () => {
    const ws = await eventsServer();
    await expect(callRpc(ws, 2, 'task.events', { taskId: 'nope' })).rejects.toMatchObject({
      code: ErrorCodes.NotFound,
    });
  });

  it('task.list carries a progress summary and stays fast for 50 tasks', async () => {
    const ws = await eventsServer();
    for (let i = 0; i < 49; i++) {
      fx.store.tasks.insert({
        id: `01TASK${String(i).padStart(20, '0')}`,
        title: `t${i}`,
        description: 'd',
        state: 'running',
        mode: 'auto',
        baseCommit: 'abc',
        integrationBranch: `orchestra/${i}`,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    const started = performance.now();
    const res = await callRpc<{ items: { state: string; progress?: { step: string } }[] }>(ws, 2, 'task.list', {
      limit: 50,
    });
    const elapsed = performance.now() - started;
    expect(res.items).toHaveLength(50);
    expect(res.items.every((t) => t.progress?.step === 'implement')).toBe(true);
    expect(elapsed).toBeLessThan(50);
    const got = await callRpc<{ task: { progress?: { step: string } } }>(ws, 3, 'task.get', { taskId: fx.taskId });
    expect(got.task.progress?.step).toBe('implement');
  });
});
