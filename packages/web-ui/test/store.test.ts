import { beforeEach, describe, expect, it } from 'vitest';
import type { CoreEvent, TaskDetail, TaskRecord } from '@orchestra/protocol';
import { createMockBridge } from '../src/bridge/host-bridge.ts';
import type { MockHostBridge } from '../src/bridge/host-bridge.ts';
import { WebUiRpcClient } from '../src/bridge/rpc-client.ts';
import { createOrchestraStore } from '../src/store/orchestra-store.ts';
import type { OrchestraStoreInstance } from '../src/store/orchestra-store.ts';

describe('useOrchestraStore', () => {
  let bridge: MockHostBridge;
  let client: WebUiRpcClient;
  let store: OrchestraStoreInstance;

  const sampleTask: TaskRecord = {
    id: 't-123',
    title: 'Sample Task',
    description: 'Sample description',
    state: 'running',
    mode: 'step',
    baseCommit: 'commit-0',
    integrationBranch: 'orchestra/t-123',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const sampleDetail: TaskDetail = {
    task: sampleTask,
    plans: [],
    subtasks: [
      {
        id: 's-1',
        taskId: 't-123',
        planId: 'p-1',
        key: 'S1',
        title: 'Subtask 1',
        spec: { description: 'desc', paths: ['src/**'], acceptance: ['done'] },
        dependsOn: [],
        state: 'in_progress',
        reviewRound: 0,
      },
    ],
    runs: [],
    reviews: [],
  };

  beforeEach(() => {
    bridge = createMockBridge();
    client = new WebUiRpcClient(bridge);
    store = createOrchestraStore({ client, bridge });
  });

  it('fetches tasks into store', async () => {
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number };
      if (msg.method === 'task.list') {
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: { items: [sampleTask] },
        });
      }
    });

    await store.getState().fetchTasks();
    expect(store.getState().tasks).toHaveLength(1);
    expect(store.getState().tasks[0]?.id).toBe('t-123');
  });

  it('selects task and fetches detail and diffs', async () => {
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number };
      if (msg.method === 'task.get') {
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: sampleDetail,
        });
      }
      if (msg.method === 'diff.list') {
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: [{ path: 'src/main.ts', status: 'modified', leftRef: 'a', rightRef: 'b' }],
        });
      }
    });

    await store.getState().selectTask('t-123');
    expect(store.getState().activeTaskId).toBe('t-123');
    expect(store.getState().activeTask?.task.title).toBe('Sample Task');
    expect(store.getState().diffs).toHaveLength(1);
  });

  it('updates subtask in place when subtask.state_changed event arrives', async () => {
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number };
      if (msg.method === 'task.get') {
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: sampleDetail,
        });
      }
      if (msg.method === 'diff.list') {
        bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
      }
    });

    await store.getState().selectTask('t-123');

    const event: CoreEvent = {
      seq: 1,
      taskId: 't-123',
      type: 'subtask.state_changed',
      ts: 2000,
      payload: {
        taskId: 't-123',
        subtaskId: 's-1',
        from: 'in_progress',
        to: 'merged',
      },
    };

    store.getState().handleEvent(event);
    const subtask = store.getState().activeTask?.subtasks.find((s) => s.id === 's-1');
    expect(subtask?.state).toBe('merged');
    expect(store.getState().lastSeq).toBe(1);
  });

  it('sets and clears pendingPermissionRequest on permission events with detail payload', async () => {
    const reqEvent: CoreEvent = {
      seq: 2,
      taskId: 't-123',
      type: 'permission.requested',
      ts: 2000,
      payload: {
        requestId: 'req-456',
        tool: 'terminal',
        detail: {
          command: 'rm -rf dist',
          cwd: '/repo',
        },
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once', duration: 'once' },
          { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once', duration: 'once' },
        ],
      },
    };

    store.getState().handleEvent(reqEvent);
    expect(store.getState().pendingPermissionRequest?.requestId).toBe('req-456');
    expect(store.getState().pendingPermissionRequest?.command).toBe('rm -rf dist');

    const resolveEvent: CoreEvent = {
      seq: 3,
      taskId: 't-123',
      type: 'permission.resolved',
      ts: 2050,
      payload: {
        requestId: 'req-456',
        optionId: 'opt-allow',
      },
    };

    store.getState().handleEvent(resolveEvent);
    expect(store.getState().pendingPermissionRequest).toBeNull();
  });

  it('triggers events.subscribe when sequence gap is detected', async () => {
    let subscribeSinceSeq: number | undefined;
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number; params?: { sinceSeq?: number } };
      if (msg.method === 'events.subscribe') {
        subscribeSinceSeq = msg.params?.sinceSeq;
        bridge.simulateHostMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: { subscriptionId: 'sub-new' },
        });
      }
      if (msg.method === 'task.list') {
        bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: [] } });
      }
    });

    store.setState({ lastSeq: 5 });

    const gapEvent: CoreEvent = {
      seq: 10,
      taskId: 't-123',
      type: 'task.created',
      ts: 2000,
      payload: { taskId: 't-123' },
    };

    await store.getState().handleEvent(gapEvent);
    expect(subscribeSinceSeq).toBe(5);
    expect(store.getState().lastSeq).toBe(10);
  });

  it('navigates and reveals view on ui.reveal_requested event', async () => {
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number };
      if (msg.method === 'task.get') {
        bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
      }
      if (msg.method === 'diff.list') {
        bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
      }
    });

    const event: CoreEvent = {
      seq: 4,
      taskId: 't-123',
      type: 'ui.reveal_requested',
      ts: 3000,
      payload: { taskId: 't-123', view: 'plan' },
    };

    await store.getState().handleEvent(event);
    expect(store.getState().currentScreen).toBe('plan');
    expect(store.getState().activeTaskId).toBe('t-123');
  });
});
