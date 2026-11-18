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

  it('applies task and subtask state changes as the core sends them (task id on the event, not in the payload)', async () => {
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: number };
      if (msg.method === 'task.get') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
      if (msg.method === 'diff.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
      if (msg.method === 'task.list') {
        bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: [sampleTask] } });
      }
    });
    await store.getState().fetchTasks();
    await store.getState().selectTask('t-123');

    // Payload shapes from the core's task.state_changed / subtask.state_changed events.
    await store.getState().handleEvent({
      seq: 1,
      taskId: 't-123',
      type: 'task.state_changed',
      ts: 2000,
      payload: { from: 'running', to: 'integrating', reason: 'every subtask merged or skipped' },
    });
    await store.getState().handleEvent({
      seq: 2,
      taskId: 't-123',
      type: 'subtask.state_changed',
      ts: 2001,
      payload: { subtaskId: 's-1', key: 'S1', from: 'in_progress', to: 'in_review', reason: 'implemented' },
    });

    expect(store.getState().tasks[0]?.state).toBe('integrating');
    expect(store.getState().activeTask?.task.state).toBe('integrating');
    expect(store.getState().activeTask?.subtasks[0]?.state).toBe('in_review');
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

  describe('failed subtask actions and run cancel', () => {
    it('retrySubtask calls subtask.retry RPC and refreshes selected task', async () => {
      let rpcParams: unknown;
      let refreshed = false;
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'subtask.retry') {
          rpcParams = msg.params;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { runId: 'r-new' } });
        }
        if (msg.method === 'task.get') {
          refreshed = true;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
        }
        if (msg.method === 'diff.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
        }
      });

      store.setState({ activeTaskId: 't-123', activeTask: sampleDetail });
      await store.getState().retrySubtask('s-1');

      expect(rpcParams).toEqual({ subtaskId: 's-1' });
      expect(refreshed).toBe(true);
    });

    it('skipSubtask calls subtask.skip RPC with reason and refreshes selected task', async () => {
      let rpcParams: unknown;
      let refreshed = false;
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'subtask.skip') {
          rpcParams = msg.params;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: null });
        }
        if (msg.method === 'task.get') {
          refreshed = true;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
        }
        if (msg.method === 'diff.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
        }
      });

      store.setState({ activeTaskId: 't-123', activeTask: sampleDetail });
      await store.getState().skipSubtask('s-1');

      expect(rpcParams).toEqual({ subtaskId: 's-1', reason: 'user skipped' });
      expect(refreshed).toBe(true);
    });

    it('reassignSubtask calls subtask.reassign RPC and refreshes selected task', async () => {
      let rpcParams: unknown;
      let refreshed = false;
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'subtask.reassign') {
          rpcParams = msg.params;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: null });
        }
        if (msg.method === 'task.get') {
          refreshed = true;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
        }
        if (msg.method === 'diff.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
        }
      });

      store.setState({ activeTaskId: 't-123', activeTask: sampleDetail });
      await store.getState().reassignSubtask('s-1', 'claude');

      expect(rpcParams).toEqual({ subtaskId: 's-1', agentId: 'claude' });
      expect(refreshed).toBe(true);
    });

    it('cancelRun calls run.cancel RPC and refreshes selected task', async () => {
      let rpcParams: unknown;
      let refreshed = false;
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'run.cancel') {
          rpcParams = msg.params;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: null });
        }
        if (msg.method === 'task.get') {
          refreshed = true;
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
        }
        if (msg.method === 'diff.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
        }
      });

      store.setState({ activeTaskId: 't-123', activeTask: sampleDetail });
      await store.getState().cancelRun('r-1');

      expect(rpcParams).toEqual({ runId: 'r-1' });
      expect(refreshed).toBe(true);
    });

    it('checkAgents calls agents.check RPC for agents and updates health', async () => {
      const checked: string[] = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: { agentId: string } };
        if (msg.method === 'agents.check') {
          checked.push(msg.params!.agentId);
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { ready: true, installed: true, authenticated: 'authenticated' },
          });
        }
      });

      store.setState({
        agents: [
          { id: 'claude', transport: 'acp', roles: ['planner'], health: { ready: false, installed: false, authenticated: 'unknown' } },
        ],
      });

      await store.getState().checkAgents();
      expect(checked).toEqual(['claude']);
      expect(store.getState().agents[0]?.health.ready).toBe(true);
    });
  });

  describe('pause and resume (P2.17)', () => {
    const pausedEvent = (seq: number, payload: Record<string, unknown>): CoreEvent => ({
      seq,
      taskId: 't-123',
      type: 'task.state_changed',
      ts: 1000 + seq,
      payload,
    });
    const budgetPause = {
      from: 'running',
      to: 'paused',
      pausedFrom: 'running',
      reason: 'budget_exceeded: usd',
      metric: 'usd',
      current: 5.88,
      limit: 5,
    };

    it('keeps the latest budget pause info per task from task.state_changed', async () => {
      store.setState({ tasks: [sampleTask], lastSeq: 0 });
      await store.getState().handleEvent(pausedEvent(1, budgetPause));
      expect(store.getState().tasks[0]?.state).toBe('paused');
      expect(store.getState().pauses['t-123']).toEqual({
        reason: 'budget_exceeded: usd',
        metric: 'usd',
        current: 5.88,
        limit: 5,
      });
    });

    it('takes the numbers from budget.exceeded when the pause event lacks them, and forgets the pause on resume', async () => {
      store.setState({ tasks: [sampleTask], lastSeq: 0 });
      await store.getState().handleEvent({
        seq: 1,
        taskId: 't-123',
        type: 'budget.exceeded',
        ts: 1001,
        payload: { metric: 'tokens', current: 12000, limit: 10000 },
      });
      await store
        .getState()
        .handleEvent(pausedEvent(2, { from: 'running', to: 'paused', pausedFrom: 'running', reason: 'budget_exceeded: tokens' }));
      expect(store.getState().pauses['t-123']).toEqual({
        reason: 'budget_exceeded: tokens',
        metric: 'tokens',
        current: 12000,
        limit: 10000,
      });

      await store.getState().handleEvent(pausedEvent(3, { from: 'paused', to: 'running', reason: 'user resume' }));
      expect(store.getState().pauses['t-123']).toBeUndefined();
    });

    it('a user pause keeps only its reason, even after an earlier budget pause', async () => {
      store.setState({ tasks: [sampleTask], lastSeq: 0 });
      await store.getState().handleEvent(pausedEvent(1, budgetPause));
      await store.getState().handleEvent(pausedEvent(2, { from: 'paused', to: 'running', reason: 'user resume' }));
      await store
        .getState()
        .handleEvent(pausedEvent(3, { from: 'running', to: 'paused', pausedFrom: 'running', reason: 'user pause' }));
      expect(store.getState().pauses['t-123']).toEqual({ reason: 'user pause' });
    });

    it('rebuilds the same pause info when the events are replayed after a gap', async () => {
      store.setState({ tasks: [sampleTask], lastSeq: 0 });
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number };
        if (msg.method === 'events.subscribe') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 's' } });
        }
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { items: [{ ...sampleTask, state: 'paused' }] },
          });
        }
      });
      // The live event arrives first (seq gap), then the core replays the older events in order.
      await store.getState().handleEvent(pausedEvent(9, budgetPause));
      await store
        .getState()
        .handleEvent(pausedEvent(4, { from: 'running', to: 'paused', pausedFrom: 'running', reason: 'user pause' }));
      await store.getState().handleEvent(pausedEvent(5, { from: 'paused', to: 'running', reason: 'user resume' }));
      await store.getState().handleEvent(pausedEvent(9, budgetPause));
      expect(store.getState().pauses['t-123']).toMatchObject({ metric: 'usd', current: 5.88, limit: 5 });
      expect(store.getState().lastSeq).toBe(9);
    });

    it('asks the core to replay events once when a paused task shows up before any event', async () => {
      const subscribes: unknown[] = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { items: [{ ...sampleTask, state: 'paused' }] },
          });
        }
        if (msg.method === 'events.subscribe') {
          subscribes.push(msg.params);
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 's' } });
        }
      });
      await store.getState().fetchTasks();
      await store.getState().fetchTasks();
      expect(subscribes).toEqual([{ sinceSeq: 0 }]);
    });

    it('does not ask for a replay when the paused task already has its pause info', async () => {
      const subscribes: unknown[] = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { items: [{ ...sampleTask, state: 'paused' }] },
          });
        }
        if (msg.method === 'events.subscribe') subscribes.push(msg.params);
      });
      store.setState({ pauses: { 't-123': { reason: 'user pause' } } });
      await store.getState().fetchTasks();
      expect(subscribes).toEqual([]);
    });

    const captureControl = () => {
      const sent: Array<{ method?: string; params?: unknown }> = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'task.pause' || msg.method === 'task.resume') {
          sent.push({ method: msg.method, params: msg.params });
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: null });
        }
        if (msg.method === 'task.get') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: sampleDetail });
        if (msg.method === 'diff.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
      });
      return sent;
    };

    it('resume after a budget pause sends task.resume with the raised budget.maxUsd', async () => {
      const sent = captureControl();
      await store.getState().controlTask('t-123', 'resume', { maxUsd: 11 });
      expect(sent).toEqual([{ method: 'task.resume', params: { taskId: 't-123', budget: { maxUsd: 11 } } }]);
    });

    it('resume after a user pause and pause send no budget', async () => {
      const sent = captureControl();
      await store.getState().controlTask('t-123', 'resume');
      await store.getState().controlTask('t-123', 'pause');
      expect(sent).toEqual([
        { method: 'task.resume', params: { taskId: 't-123' } },
        { method: 'task.pause', params: { taskId: 't-123' } },
      ]);
    });
  });

  describe('budget and permission notices', () => {
    it('pushes a notice on budget.warning and budget.exceeded events', async () => {
      const warnEvent: CoreEvent = {
        seq: 5,
        taskId: 't-123',
        type: 'budget.warning',
        ts: 5000,
        payload: { message: '80% budget reached' },
      };
      await store.getState().handleEvent(warnEvent);
      expect(store.getState().notices).toHaveLength(1);
      expect(store.getState().notices[0]).toMatchObject({
        kind: 'budget_warning',
        at: 5000,
      });

      const exceededEvent: CoreEvent = {
        seq: 6,
        taskId: 't-123',
        type: 'budget.exceeded',
        ts: 6000,
        payload: { message: 'Budget limit exceeded' },
      };
      await store.getState().handleEvent(exceededEvent);
      expect(store.getState().notices).toHaveLength(2);
      expect(store.getState().notices[1]).toMatchObject({
        kind: 'budget_exceeded',
        at: 6000,
      });
    });

    it('pushes permission_rejected notice on policy rejection', async () => {
      const rejectEvent: CoreEvent = {
        seq: 7,
        taskId: 't-123',
        type: 'permission.resolved',
        ts: 7000,
        payload: {
          requestId: 'p-1',
          tool: 'terminal',
          decision: 'reject',
          decidedBy: 'policy',
          reason: 'deny_list',
        },
      };

      await store.getState().handleEvent(rejectEvent);
      expect(store.getState().notices).toHaveLength(1);
      expect(store.getState().notices[0]).toMatchObject({
        kind: 'permission_rejected',
        at: 7000,
      });
    });

    it('handles permission.resolved without throwing when request was not pending', async () => {
      store.setState({ pendingPermissionRequest: null });
      const timedOutEvent: CoreEvent = {
        seq: 8,
        taskId: 't-123',
        type: 'permission.resolved',
        ts: 8000,
        payload: {
          requestId: 'p-timed-out',
          decision: 'reject',
          decidedBy: 'timeout',
        },
      };

      await expect(store.getState().handleEvent(timedOutEvent)).resolves.not.toThrow();
      expect(store.getState().pendingPermissionRequest).toBeNull();
    });
  });
});
