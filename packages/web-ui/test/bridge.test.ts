import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { createIntelliJBridge, createMockBridge, detectHost } from '../src/bridge/host-bridge.ts';
import type { IntelliJWindow } from '../src/bridge/host-bridge.ts';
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

describe('IntelliJ bridge (P3.5)', () => {
  type Query = Parameters<NonNullable<IntelliJWindow['cefQuery']>>[0];

  function fakeWindow(withQuery = true) {
    const queries: Query[] = [];
    const win: IntelliJWindow = {};
    const install = () => {
      win.cefQuery = (q) => {
        queries.push(q);
      };
    };
    if (withQuery) install();
    return { win, queries, install, frames: () => queries.map((q) => JSON.parse(q.request)) };
  }

  it('intellij bridge sends frames through cefQuery', () => {
    const { win, frames } = fakeWindow();
    const bridge = createIntelliJBridge(win);
    bridge.send({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} });
    expect(frames()).toEqual([{ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} }]);
  });

  it('core responses and notifications from orchestraReceive reach the rpc client', async () => {
    const { win, frames } = fakeWindow();
    const client = new WebUiRpcClient(createIntelliJBridge(win));
    const events: CoreEvent[] = [];
    client.onEvent((e) => events.push(e));

    const pending = client.call('task.list', {});
    const [request] = frames();
    win.orchestraReceive?.({ jsonrpc: '2.0', id: request.id, result: { items: [], nextCursor: null } });
    await expect(pending).resolves.toEqual({ items: [], nextCursor: null });

    // A host may also pass the frame as a JSON string.
    win.orchestraReceive?.(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: { seq: 3, taskId: null, type: 'agent.health_changed', ts: 0, payload: {} },
      }),
    );
    expect(events.map((e) => e.seq)).toEqual([3]);
  });

  it('intellij bridge resolves ide calls from orchestraReceive by id', async () => {
    const { win, frames } = fakeWindow();
    const bridge = createIntelliJBridge(win);
    const seen: unknown[] = [];
    bridge.onMessage((m) => seen.push(m));

    const first = bridge.callIde('ide.getContext', undefined);
    const second = bridge.callIde('ide.openFile', { path: 'a.ts', line: 2 });
    const [f1, f2] = frames();
    expect(f1).toMatchObject({ jsonrpc: '2.0', method: 'ide.getContext' });
    expect(f2).toMatchObject({ jsonrpc: '2.0', method: 'ide.openFile', params: { path: 'a.ts', line: 2 } });
    expect(f1.id).toMatch(/^ide_\d+$/);
    expect(f1.id).not.toBe(f2.id);

    win.orchestraReceive?.({ jsonrpc: '2.0', id: f2.id, result: null });
    win.orchestraReceive?.({ jsonrpc: '2.0', id: f1.id, result: { workspaceRoot: '/repo' } });
    await expect(first).resolves.toEqual({ workspaceRoot: '/repo' });
    await expect(second).resolves.toBeNull();
    // ide responses are consumed by the bridge, not forwarded.
    expect(seen).toEqual([]);
  });

  it('an ide error response rejects the call', async () => {
    const { win, frames } = fakeWindow();
    const bridge = createIntelliJBridge(win);
    const call = bridge.callIde('ide.openDiff', { path: 'a.ts', leftRef: 'a', rightRef: 'b' });
    win.orchestraReceive?.({
      jsonrpc: '2.0',
      id: frames()[0].id,
      error: { code: -32000, message: 'no such ref' },
    });
    await expect(call).rejects.toMatchObject({ message: 'no such ref' });
  });

  it('intellij bridge rejects an ide call when cefQuery reports failure', async () => {
    const { win, queries } = fakeWindow();
    const bridge = createIntelliJBridge(win);
    const call = bridge.callIde('ide.notify', { level: 'info', message: 'hi' });
    queries[0]?.onFailure(1, 'host gone');
    await expect(call).rejects.toThrow('host gone');
  });

  it('a core frame cefQuery fails to deliver becomes an error response', async () => {
    const { win, queries } = fakeWindow();
    const client = new WebUiRpcClient(createIntelliJBridge(win));
    const call = client.call('task.get', { taskId: 't' });
    queries[0]?.onFailure(503, 'core not connected');
    await expect(call).rejects.toMatchObject({ message: 'core not connected' });
  });

  it('queues frames until the host installs cefQuery, then flushes them in order', async () => {
    const { win, install, frames } = fakeWindow(false);
    const bridge = createIntelliJBridge(win);
    bridge.send({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} });
    void bridge.callIde('ide.getContext', undefined);
    expect(frames()).toEqual([]);

    install();
    win.orchestraReceive?.({ jsonrpc: '2.0', method: 'connection', params: { connected: true } });
    expect(frames().map((f) => f.method)).toEqual(['task.list', 'ide.getContext']);
  });
});

describe('detectHost (P3.5)', () => {
  it('picks the host from the page globals and the host query parameter', () => {
    expect(detectHost({ acquireVsCodeApi: () => ({}) }, '')).toBe('vscode');
    expect(detectHost({ cefQuery: () => {} }, '')).toBe('intellij');
    expect(detectHost({}, '?host=intellij')).toBe('intellij');
    expect(detectHost({}, '')).toBe('mock');
  });
});
