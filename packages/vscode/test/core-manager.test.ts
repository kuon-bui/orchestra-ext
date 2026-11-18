import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { CoreManager } from '../src/core-manager.ts';
import type { CoreLockData } from '../src/lock.ts';

class MockWebSocket extends EventEmitter {
  readyState = 1; // OPEN
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
    // Answer the event subscription CoreManager makes after hello, so tests only have to answer hello.
    const msg = JSON.parse(data);
    if (msg.method === 'events.subscribe') {
      queueMicrotask(() => this.simulateServerMessage({ jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 'sub-1' } }));
    }
  }

  close() {
    this.readyState = 3; // CLOSED
    this.emit('close');
  }

  simulateServerMessage(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
}

/** wsFactory that opens the socket and answers hello once CoreManager has created it (no fixed-delay race). */
function autoOpeningFactory(ws: MockWebSocket) {
  return (() => {
    setTimeout(() => {
      ws.emit('open');
      const helloReq = JSON.parse(ws.sent[0]!);
      ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    }, 0);
    return ws;
  }) as unknown as (url: string) => never;
}

describe('CoreManager', () => {
  it('connects to core, handshakes with hello and ide clientKind, and calls RPC methods', async () => {
    const ws = new MockWebSocket();
    const wsFactory = () => ws;

    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      wsFactory: wsFactory as unknown as (url: string) => never,
    });

    const connectPromise = manager.connect(54321, 'token-123');

    // Simulate open
    ws.emit('open');

    // Verify hello was sent
    expect(ws.sent).toHaveLength(1);
    const helloReq = JSON.parse(ws.sent[0]!);
    expect(helloReq.method).toBe('hello');
    expect(helloReq.params.token).toBe('token-123');
    expect(helloReq.params.clientKind).toBe('ide');

    // Reply to hello
    ws.simulateServerMessage({
      jsonrpc: '2.0',
      id: helloReq.id,
      result: { coreVersion: '0.1.0', protocolVersion: 1 },
    });

    await connectPromise;
    expect(manager.isConnected()).toBe(true);

    // Call RPC method
    const callPromise = manager.call('task.list', { limit: 5 });
    const taskListReq = JSON.parse(ws.sent[2]!);
    expect(taskListReq.method).toBe('task.list');

    ws.simulateServerMessage({
      jsonrpc: '2.0',
      id: taskListReq.id,
      result: { items: [{ id: 't1', title: 'Task 1' }] },
    });

    const res = await callPromise;
    expect(res.items).toHaveLength(1);
  });

  it('emits onRevealRequested event when ui.reveal_requested event is received', async () => {
    const ws = new MockWebSocket();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      wsFactory: (() => ws) as unknown as (url: string) => never,
    });

    const connectPromise = manager.connect(54321, 'token-123');
    ws.emit('open');
    const helloReq = JSON.parse(ws.sent[0]!);
    ws.simulateServerMessage({
      jsonrpc: '2.0',
      id: helloReq.id,
      result: {},
    });
    await connectPromise;

    const reveals: Array<{ taskId: string; view?: string }> = [];
    manager.onRevealRequested((payload) => reveals.push(payload));

    const revealEvent: CoreEvent = {
      seq: 1,
      taskId: 't-123',
      type: 'ui.reveal_requested',
      ts: Date.now(),
      payload: { taskId: 't-123', view: 'plan' },
    };

    ws.simulateServerMessage({
      jsonrpc: '2.0',
      method: 'event',
      params: revealEvent,
    });

    expect(reveals).toHaveLength(1);
    expect(reveals[0]).toEqual({ taskId: 't-123', view: 'plan' });
  });

  it('subscribes to every core event right after hello, before it reports connected', async () => {
    const ws = new MockWebSocket();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      wsFactory: (() => ws) as unknown as (url: string) => never,
    });
    const events: CoreEvent[] = [];
    manager.onEvent((e) => events.push(e));

    const connectPromise = manager.connect(54321, 'token-123');
    ws.emit('open');
    const helloReq = JSON.parse(ws.sent[0]!);
    ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    await connectPromise;

    // The core pushes events only to connections that subscribed (rpc/server.ts events.subscribe).
    expect(ws.sent).toHaveLength(2);
    const subscribeReq = JSON.parse(ws.sent[1]!);
    expect(subscribeReq.method).toBe('events.subscribe');
    expect(subscribeReq.params).toEqual({});
    expect(manager.isConnected()).toBe(true);

    ws.simulateServerMessage({
      jsonrpc: '2.0',
      method: 'event',
      params: { seq: 1, taskId: 't-1', type: 'task.state_changed', ts: 1, payload: { from: 'draft', to: 'planning' } },
    });
    expect(events.map((e) => e.type)).toEqual(['task.state_changed']);
  });

  it('hello uses clientName from options and clientKind: ide', async () => {
    const ws = new MockWebSocket();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      clientName: 'Antigravity IDE',
      wsFactory: (() => ws) as unknown as (url: string) => never,
    });

    const connectPromise = manager.connect(54321, 'token-123');
    ws.emit('open');
    const helloReq = JSON.parse(ws.sent[0]!);
    expect(helloReq.params.clientName).toBe('Antigravity IDE');
    expect(helloReq.params.clientKind).toBe('ide');
    ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    await connectPromise;
  });

  it('ensureConnected with a valid lock connects without calling spawnCore', async () => {
    const ws = new MockWebSocket();
    let spawnCalled = false;
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      wsFactory: (() => ws) as unknown as (url: string) => never,
      spawnCore: () => {
        spawnCalled = true;
      },
      readLock: () => ({
        port: 12345,
        token: 'tok-abc',
        pid: 9999,
        coreVersion: '0.1.0',
        protocolVersion: 1,
        startedAt: 1,
      }),
    });

    const p = manager.ensureConnected();
    ws.emit('open');
    const helloReq = JSON.parse(ws.sent[0]!);
    ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    const res = await p;

    expect(res).toBe('connected');
    expect(spawnCalled).toBe(false);
  });

  it('ensureConnected with no lock calls spawnCore once, connects when lock appears, and returns spawned', async () => {
    const ws = new MockWebSocket();
    let spawnArgs: { cmd: string; args: string[]; env: Record<string, string> } | undefined;
    let lockState: CoreLockData | undefined = undefined;

    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 10,
      wsFactory: autoOpeningFactory(ws),
      corePath: () => ({ ok: true, path: '/bin/core.exe' }),
      coreEnv: () => ({ EXTRA_VAR: '1' }),
      spawnCore: (cmd, args, env) => {
        spawnArgs = { cmd, args, env };
        // Simulate core appearing after spawn
        setTimeout(() => {
          lockState = {
            port: 12345,
            token: 'tok-abc',
            pid: 9999,
            coreVersion: '0.1.0',
            protocolVersion: 1,
            startedAt: 1,
          };
        }, 30);
      },
      readLock: () => lockState,
    });

    const p = manager.ensureConnected();

    const res = await p;
    expect(res).toBe('spawned');
    expect(spawnArgs).toBeDefined();
    expect(spawnArgs?.cmd).toBe('/bin/core.exe');
    expect(spawnArgs?.args).toEqual(['serve', '--repo', '/test/repo']);
    expect(spawnArgs?.env.EXTRA_VAR).toBe('1');
  });

  it('ensureConnected with lock port: 0 connects when port becomes valid without spawning', async () => {
    const ws = new MockWebSocket();
    let spawnCalled = false;
    let currentPort = 0;

    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 10,
      wsFactory: autoOpeningFactory(ws),
      spawnCore: () => {
        spawnCalled = true;
      },
      readLock: () => ({
        port: currentPort,
        token: 'tok-abc',
        pid: 9999,
        coreVersion: '0.1.0',
        protocolVersion: 1,
        startedAt: 1,
      }),
    });

    setTimeout(() => {
      currentPort = 12345;
    }, 30);

    const p = manager.ensureConnected();

    const res = await p;
    expect(res).toBe('connected');
    expect(spawnCalled).toBe(false);
  });

  it('ensureConnected returns { error } when corePath returns not_found', async () => {
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      corePath: () => ({ ok: false, reason: 'not_found', tried: ['/path/1', '/path/2'] }),
      readLock: () => undefined,
    });

    const res = await manager.ensureConnected();
    expect(res).toHaveProperty('error');
    expect((res as { error: string }).error).toContain('/path/1');
  });
});

const LOCK: CoreLockData = { port: 12345, token: 'tok-abc', pid: 9999, coreVersion: '0.1.0', protocolVersion: 1, startedAt: 1 };

/** A wsFactory that hands out a fresh auto-opening socket per connection, and keeps them all. */
function socketsFactory() {
  const sockets: MockWebSocket[] = [];
  const factory = (() => {
    const ws = new MockWebSocket();
    sockets.push(ws);
    return autoOpeningFactory(ws)('');
  }) as unknown as (url: string) => never;
  return { sockets, factory };
}

describe('CoreManager: first use and lost connections (P2.18)', () => {
  it('shares one ensureConnected between concurrent callers (one spawn)', async () => {
    let spawns = 0;
    let lock: CoreLockData | undefined;
    const { factory } = socketsFactory();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 5,
      wsFactory: factory,
      corePath: () => ({ ok: true, path: '/bin/core.exe' }),
      spawnCore: () => {
        spawns++;
        setTimeout(() => (lock = LOCK), 20);
      },
      readLock: () => lock,
    });

    const [a, b] = await Promise.all([manager.ensureConnected(), manager.ensureConnected()]);
    expect(a).toBe('spawned');
    expect(b).toBe('spawned');
    expect(spawns).toBe(1);
    expect(await manager.ensureConnected()).toBe('connected');
    manager.dispose();
  });

  it('reports the spawn error itself instead of waiting for the lock timeout', async () => {
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 5,
      lockTimeoutMs: 5_000,
      corePath: () => ({ ok: true, path: 'C:/core.exe' }),
      spawnCore: () => {
        const child = new EventEmitter();
        setTimeout(() => child.emit('error', new Error('EACCES: permission denied, spawn C:/core.exe')), 10);
        return child;
      },
      readLock: () => undefined,
    });
    const started = Date.now();
    const res = await manager.ensureConnected();
    expect(res).toEqual({ error: 'Could not start the Orchestra core: EACCES: permission denied, spawn C:/core.exe' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reports a spawn that throws synchronously', async () => {
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      corePath: () => ({ ok: true, path: 'C:/core.exe' }),
      spawnCore: () => {
        throw new Error('ENOENT');
      },
      readLock: () => undefined,
    });
    expect(await manager.ensureConnected()).toEqual({ error: 'Could not start the Orchestra core: ENOENT' });
  });

  it('a closed socket reports the loss, reconnects by spawning again, and reports connected', async () => {
    let lock: CoreLockData | undefined = LOCK;
    let spawns = 0;
    const { sockets, factory } = socketsFactory();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 5,
      reconnectDelaysMs: [10, 10, 10],
      wsFactory: factory,
      corePath: () => ({ ok: true, path: '/bin/core.exe' }),
      spawnCore: () => {
        spawns++;
        setTimeout(() => (lock = LOCK), 10);
      },
      readLock: () => lock,
    });
    const states: string[] = [];
    manager.onConnectionChange((s) => states.push(s.state));

    expect(await manager.ensureConnected()).toBe('connected');
    expect(states).toEqual(['connected']);

    // The core dies: its lock goes away and the socket closes.
    lock = undefined;
    sockets[0]!.close();
    expect(manager.isConnected()).toBe(false);
    expect(states).toEqual(['connected', 'disconnected']);

    await expect.poll(() => states.at(-1), { timeout: 2_000 }).toBe('connected');
    expect(states).toContain('reconnecting');
    expect(spawns).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(manager.isConnected()).toBe(true);
    manager.dispose();
  });

  it('gives up after the last backoff step and reports the failure', async () => {
    const { sockets, factory } = socketsFactory();
    let lock: CoreLockData | undefined = LOCK;
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 5,
      lockTimeoutMs: 20,
      reconnectDelaysMs: [5, 5],
      wsFactory: factory,
      corePath: () => ({ ok: false, reason: 'not_found', tried: ['/gone/core.exe'] }),
      readLock: () => lock,
    });
    const states: Array<{ state: string; error?: string }> = [];
    manager.onConnectionChange((s) => states.push(s));
    await manager.ensureConnected();
    lock = undefined;
    sockets[0]!.close();

    await expect.poll(() => states.at(-1)?.state, { timeout: 2_000 }).toBe('failed');
    expect(states.filter((s) => s.state === 'reconnecting')).toHaveLength(2);
    expect(states.at(-1)?.error).toContain('/gone/core.exe');
    manager.dispose();
  });

  it('does not reconnect after dispose', async () => {
    const { sockets, factory } = socketsFactory();
    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      reconnectDelaysMs: [5],
      wsFactory: factory,
      readLock: () => LOCK,
    });
    const states: string[] = [];
    manager.onConnectionChange((s) => states.push(s.state));
    await manager.ensureConnected();
    manager.dispose();
    await new Promise((r) => setTimeout(r, 30));
    expect(states).toEqual(['connected']);
    expect(sockets).toHaveLength(1);
  });
});
