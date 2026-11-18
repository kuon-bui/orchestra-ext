import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { systemClock } from '../util/clock.ts';
import { TaskService } from '../orchestrator/task-service.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { repoDataDir } from '../util/paths.ts';
import { acquireCoreLock, readCoreLock, releaseCoreLock, updateCoreLock } from './lock.ts';
import { killTree } from '../util/process-tree.ts';
import { createRpcServer } from './server.ts';
import type { RpcServer } from './server.ts';
import { RpcClient, connectOrSpawn, defaultServeCommand } from './client.ts';

let repo: TempRepo;
let fx: StoreFixture;
let server: RpcServer | undefined;
let client: RpcClient | undefined;
const TEST_TOKEN = 'client-test-secret-token-32-chars';

beforeEach(() => {
  repo = createTempRepo();
  fx = createStoreFixture();
});

afterEach(async () => {
  if (client) {
    await client.close();
    client = undefined;
  }
  if (server) {
    await server.close();
    server = undefined;
  }
  const lock = readCoreLock(repo.path);
  if (lock && lock.pid !== process.pid) {
    await killTree(lock.pid);
  }
  releaseCoreLock(repo.path);
  fx.cleanup();
  repo.cleanup();
});

describe('RpcClient', () => {
  it('connects to an existing core server via core.lock', async () => {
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

    await acquireCoreLock(repo.path, {
      port: 0,
      token: TEST_TOKEN,
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });
    updateCoreLock(repo.path, { port: server.port });

    client = await connectOrSpawn(repo.path, {
      clientName: 'test-client',
      clientVersion: '1.0.0',
      spawnAllowed: false,
    });

    const createRes = await client.call('task.create', {
      title: 'Client Created Task',
      description: 'Via typed client',
      mode: 'auto',
    });
    expect(createRes).toHaveProperty('taskId');

    const getRes = await client.call('task.get', { taskId: createRes.taskId });
    expect(getRes.task.title).toBe('Client Created Task');
  });

  it('subscribes to events and receives live streaming events', async () => {
    const bus = createEventBus();
    const publisher = createEventPublisher(fx.store, bus);

    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus,
      logger: createTestLogger(),
    });

    await acquireCoreLock(repo.path, {
      port: 0,
      token: TEST_TOKEN,
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });
    updateCoreLock(repo.path, { port: server.port });

    client = await connectOrSpawn(repo.path, { spawnAllowed: false });

    const receivedEvents: CoreEvent[] = [];
    client.onEvent((ev) => receivedEvents.push(ev));

    const subId = await client.subscribeEvents(fx.taskId);
    expect(typeof subId).toBe('string');

    publisher.transact((append) => {
      append({
        taskId: fx.taskId,
        type: 'task.state_changed',
        ts: Date.now(),
        payload: { from: 'draft', to: 'running' },
      });
    });

    await vi.waitFor(() => {
      expect(receivedEvents).toHaveLength(1);
      expect(receivedEvents[0]?.type).toBe('task.state_changed');
    });
  });

  it('connectOrSpawn waits for starting lock with port 0 to bind port', async () => {
    server = await createRpcServer({
      repoPath: repo.path,
      token: TEST_TOKEN,
      port: 0,
      store: fx.store,
      bus: createEventBus(),
      logger: createTestLogger(),
    });

    await acquireCoreLock(repo.path, {
      port: 0,
      token: TEST_TOKEN,
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });

    setTimeout(() => {
      updateCoreLock(repo.path, { port: server!.port });
    }, 150);

    client = await connectOrSpawn(repo.path, {
      clientName: 'test-client',
      clientVersion: '1.0.0',
      spawnAllowed: false,
      timeoutMs: 5000,
    });

    expect(client).toBeDefined();
  });

  it('two connectOrSpawn calls in parallel end with one core server', async () => {
    const mainPath = path.resolve(__dirname, '../cli/main.ts');
    const spawnOpts = {
      spawnCommand: {
        command: process.execPath,
        args: [mainPath, 'serve', '--repo', repo.path, '--idle-timeout-sec', '0.1'],
      },
    };

    let c1: RpcClient | undefined;
    let c2: RpcClient | undefined;
    let serverPid: number | undefined;
    try {
      [c1, c2] = await Promise.all([
        connectOrSpawn(repo.path, spawnOpts),
        connectOrSpawn(repo.path, spawnOpts),
      ]);
      serverPid = readCoreLock(repo.path)?.pid;
      const list1 = await c1.call('task.list', {});
      const list2 = await c2.call('task.list', {});
      expect(list1).toHaveProperty('items');
      expect(list2).toHaveProperty('items');
    } finally {
      const lock = readCoreLock(repo.path);
      if (c1) await c1.close();
      if (c2) await c2.close();
      const pid = serverPid ?? lock?.pid;
      if (pid) {
        await killTree(pid);
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  }, 30000);

  it('invokes onClose listener when underlying websocket closes', async () => {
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

    await acquireCoreLock(repo.path, {
      port: 0,
      token: TEST_TOKEN,
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    });
    updateCoreLock(repo.path, { port: server.port });

    client = await connectOrSpawn(repo.path, { spawnAllowed: false });
    let closeFired = false;
    const unsub = client.onClose(() => {
      closeFired = true;
    });

    await server.close();
    server = undefined;

    await vi.waitFor(() => expect(closeFired).toBe(true));
    unsub();
  });
});


describe('defaultServeCommand', () => {
  it('runs main.ts with the current node from source, and the binary itself inside a SEA', () => {
    const source = defaultServeCommand('/repo', { isSea: () => false, execPath: '/usr/bin/node' });
    expect(source.command).toBe('/usr/bin/node');
    expect(source.args.slice(1)).toEqual(['serve', '--repo', '/repo']);
    expect(source.args[0]?.replaceAll('\\', '/')).toMatch(/\/cli\/main\.ts$/);
    expect(defaultServeCommand('/repo', { isSea: () => true, execPath: '/opt/orchestra-core' })).toEqual({
      command: '/opt/orchestra-core',
      args: ['serve', '--repo', '/repo'],
    });
  });
});
