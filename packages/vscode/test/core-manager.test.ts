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
});
