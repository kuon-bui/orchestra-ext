import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { createMockBridge } from '../src/bridge/host-bridge.ts';
import { WebUiRpcClient } from '../src/bridge/rpc-client.ts';

describe('HostBridge and WebUiRpcClient', () => {
  it('sends JSON-RPC requests through bridge and resolves matching response', async () => {
    const bridge = createMockBridge();
    const client = new WebUiRpcClient(bridge);

    // Mock host handler that replies to JSON-RPC requests
    bridge.onHostReceive((raw: unknown) => {
      const msg = raw as { jsonrpc?: string; id?: number | string; method?: string };
      if (msg.jsonrpc === '2.0' && msg.id !== undefined) {
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { items: [{ id: 't1', title: 'Task 1', state: 'running' }] },
          });
        }
      }
    });

    const result = await client.call('task.list', { limit: 10 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Task 1');
  });

  it('rejects JSON-RPC request when host returns error', async () => {
    const bridge = createMockBridge();
    const client = new WebUiRpcClient(bridge);

    bridge.onHostReceive((raw: unknown) => {
      const msg = raw as { jsonrpc?: string; id?: number | string; method?: string };
      if (msg.jsonrpc === '2.0' && msg.id !== undefined) {
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32001, message: 'Task not found' },
        });
      }
    });

    await expect(client.call('task.get', { taskId: 'nonexistent' })).rejects.toMatchObject({
      code: -32001,
      message: 'Task not found',
    });
  });

  it('dispatches CoreEvent to onEvent listeners', async () => {
    const bridge = createMockBridge();
    const client = new WebUiRpcClient(bridge);

    const received: CoreEvent[] = [];
    const unsubscribe = client.onEvent((ev) => received.push(ev));

    const sampleEvent: CoreEvent = {
      seq: 1,
      taskId: 't1',
      type: 'task.state_changed',
      ts: 1000,
      payload: { from: 'draft', to: 'running' },
    };

    bridge.simulateHostMessage({
      jsonrpc: '2.0',
      method: 'event',
      params: sampleEvent,
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.seq).toBe(1);

    unsubscribe();
    bridge.simulateHostMessage({
      jsonrpc: '2.0',
      method: 'event',
      params: { ...sampleEvent, seq: 2 },
    });
    expect(received).toHaveLength(1);
  });

  it('routes ide.* calls to bridge host handler', async () => {
    const bridge = createMockBridge();

    bridge.setIdeHandler('ide.getContext', async () => ({
      workspaceRoot: '/path/to/repo',
      theme: 'dark',
      language: 'vi',
    }));

    const context = await bridge.callIde('ide.getContext', undefined);
    expect(context.theme).toBe('dark');
    expect(context.language).toBe('vi');

    bridge.setIdeHandler('ide.openFile', async (params) => {
      expect(params.path).toBe('src/main.ts');
      return null;
    });

    await bridge.callIde('ide.openFile', { path: 'src/main.ts', line: 10 });
  });
});
