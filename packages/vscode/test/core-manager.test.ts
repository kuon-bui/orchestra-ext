import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { CoreManager } from '../src/core-manager.ts';

class MockWebSocket extends EventEmitter {
  readyState = 1; // OPEN
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this.emit('close');
  }

  simulateServerMessage(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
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
    const taskListReq = JSON.parse(ws.sent[1]!);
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
    let lockState: any = undefined;

    const manager = new CoreManager({
      workspaceRoot: '/test/repo',
      pollIntervalMs: 10,
      wsFactory: (() => ws) as unknown as (url: string) => never,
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

    // Handle WebSocket opening and responding
    const p = manager.ensureConnected();
    setTimeout(() => {
      ws.emit('open');
      const helloReq = JSON.parse(ws.sent[0]!);
      ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    }, 50);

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
      wsFactory: (() => ws) as unknown as (url: string) => never,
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
    setTimeout(() => {
      ws.emit('open');
      const helloReq = JSON.parse(ws.sent[0]!);
      ws.simulateServerMessage({ jsonrpc: '2.0', id: helloReq.id, result: {} });
    }, 50);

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
