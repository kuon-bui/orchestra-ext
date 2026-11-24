import { beforeEach, describe, expect, it } from 'vitest';
import type { CoreEvent, TaskDetail, TaskRecord } from '@orchestra/protocol';
import { createMockBridge } from '../src/bridge/host-bridge.ts';
import type { MockHostBridge } from '../src/bridge/host-bridge.ts';
import { WebUiRpcClient } from '../src/bridge/rpc-client.ts';
import { createOrchestraStore, noticeOnFailure } from '../src/store/orchestra-store.ts';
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

  describe('replays and dedupe (P2.18)', () => {
    /** Answers task.list / events.subscribe / agents.list; records every RPC. */
    const answer = (opts: { tasks?: TaskRecord[]; subscribe?: () => boolean } = {}) => {
      const sent: Array<{ method?: string; params?: unknown }> = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        sent.push({ method: msg.method, params: msg.params });
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: opts.tasks ?? [] } });
        }
        if (msg.method === 'agents.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
        if (msg.method === 'events.subscribe') {
          const ok = opts.subscribe?.() ?? true;
          bridge.simulateHostMessage(
            ok
              ? { jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 's' } }
              : { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Not connected' } },
          );
        }
      });
      return sent;
    };
    const ev = (seq: number, type: CoreEvent['type'], payload: unknown, taskId: string | null = 't-123'): CoreEvent => ({
      seq,
      taskId,
      type,
      ts: 1_000 + seq,
      payload,
    });

    it('the first live event in a repo with history does not trigger a replay from 0', async () => {
      const sent = answer();
      await store.getState().handleEvent(ev(500, 'run.started', {}));
      expect(sent.filter((m) => m.method === 'events.subscribe')).toEqual([]);
      expect(store.getState().lastSeq).toBe(500);
      // The next event in sequence is not a gap either.
      await store.getState().handleEvent(ev(501, 'run.ended', {}));
      expect(sent.filter((m) => m.method === 'events.subscribe')).toEqual([]);
    });

    it('applying the same event twice changes nothing', async () => {
      answer();
      store.setState({ tasks: [sampleTask] });
      const warning = ev(10, 'budget.warning', { message: '80% budget reached' });
      const paused = ev(11, 'task.state_changed', { from: 'running', to: 'paused', reason: 'user pause' });
      await store.getState().handleEvent(warning);
      await store.getState().handleEvent(paused);
      const before = store.getState();
      await store.getState().handleEvent(warning);
      await store.getState().handleEvent(paused);
      const after = store.getState();
      expect(after.notices).toBe(before.notices);
      expect(after.notices).toHaveLength(1);
      expect(after.pauses).toBe(before.pauses);
      expect(after.tasks).toBe(before.tasks);
    });

    it('dedupes notices by seq, even when two notices share a timestamp', async () => {
      answer();
      await store.getState().handleEvent({ ...ev(20, 'budget.warning', { message: 'a' }), ts: 5 });
      await store.getState().handleEvent({ ...ev(21, 'budget.warning', { message: 'b' }), ts: 5 });
      expect(store.getState().notices.map((n) => n.seq)).toEqual([20, 21]);
      store.getState().dismissNotice(20);
      expect(store.getState().notices.map((n) => n.text)).toEqual(['b']);
    });

    it('history replayed for pause info sets the pause but no notice, modal or stale state', async () => {
      answer({ tasks: [{ ...sampleTask, state: 'paused' }] });
      store.setState({ tasks: [{ ...sampleTask, state: 'paused' }] });
      // A live event first: the board has seen seq 100.
      await store.getState().handleEvent(ev(100, 'run.started', {}, 't-other'));
      // Then the replay from 0 brings older events.
      await store.getState().handleEvent(ev(3, 'permission.requested', { requestId: 'old', tool: 'Bash', options: [] }));
      await store
        .getState()
        .handleEvent(ev(4, 'budget.exceeded', { message: 'Budget exceeded', metric: 'usd', current: 5.88, limit: 5 }));
      await store
        .getState()
        .handleEvent(ev(5, 'task.state_changed', { from: 'running', to: 'paused', reason: 'budget_exceeded: usd' }));
      const s = store.getState();
      expect(s.pendingPermissionRequest).toBeNull();
      expect(s.notices).toEqual([]);
      expect(s.pauses['t-123']).toEqual({ reason: 'budget_exceeded: usd', metric: 'usd', current: 5.88, limit: 5 });
      expect(s.lastSeq).toBe(100);
    });

    it('history never overrides what a live event already said about a task', async () => {
      answer();
      store.setState({ tasks: [sampleTask] });
      await store
        .getState()
        .handleEvent(ev(50, 'task.state_changed', { from: 'paused', to: 'running', reason: 'user resume' }));
      await store
        .getState()
        .handleEvent(ev(7, 'task.state_changed', { from: 'running', to: 'paused', reason: 'user pause' }));
      expect(store.getState().tasks[0]?.state).toBe('running');
      expect(store.getState().pauses['t-123']).toBeUndefined();
    });

    it('marks the pause replay done only after it succeeded, retrying a failed one at most 3 times', async () => {
      let calls = 0;
      answer({ tasks: [{ ...sampleTask, state: 'paused' }], subscribe: () => ++calls > 2 });
      await store.getState().fetchTasks();
      await expect.poll(() => calls, { timeout: 5_000 }).toBe(3);
      await store.getState().fetchTasks();
      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toBe(3);
    });

    it('gives up after 3 failed replays and lets the paused task resume without pause info', async () => {
      let calls = 0;
      answer({
        tasks: [{ ...sampleTask, state: 'paused' }],
        subscribe: () => {
          calls++;
          return false;
        },
      });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123'], { timeout: 5_000 }).toEqual({});
      expect(calls).toBe(3);
    });

    it('a replay that brings no pause info leaves the pause known but empty', async () => {
      answer({ tasks: [{ ...sampleTask, state: 'paused' }] });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123']).toEqual({});
    });

    it('a lost connection shows as disconnected, and a reconnect refetches tasks and agents', async () => {
      const sent = answer();
      bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: false } });
      expect(store.getState().connected).toBe(false);
      bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: true } });
      expect(store.getState().connected).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(sent.map((m) => m.method)).toEqual(expect.arrayContaining(['task.list', 'agents.list']));
    });

    it('reads a permission command from rawInput and a path from locations, as the core does', async () => {
      answer();
      await store.getState().handleEvent(
        ev(30, 'permission.requested', {
          requestId: 'p1',
          tool: 'Bash',
          detail: { rawInput: { command: 'npm test' }, locations: [{ path: 'C:/repo/a.ts' }] },
          options: [],
        }),
      );
      expect(store.getState().pendingPermissionRequest).toMatchObject({ command: 'npm test', path: 'C:/repo/a.ts' });
    });

    it('noticeOnFailure turns a rejected action into a notice instead of an unhandled rejection', async () => {
      noticeOnFailure(store, Promise.reject(new Error('subtask not failed')));
      await new Promise((r) => setTimeout(r, 0));
      expect(store.getState().notices).toEqual([
        expect.objectContaining({ kind: 'action_failed', text: 'subtask not failed' }),
      ]);
    });
  });

  describe('history replay and agent health (P2.19)', () => {
    const ev = (seq: number, type: CoreEvent['type'], payload: unknown, taskId: string | null = 't-123'): CoreEvent => ({
      seq,
      taskId,
      type,
      ts: 1_000 + seq,
      payload,
    });
    const history: CoreEvent[] = [
      ev(1, 'budget.warning', { message: '80% budget reached' }),
      ev(2, 'permission.resolved', { requestId: 'p-old', decision: 'reject', decidedBy: 'policy', reason: 'deny_list' }),
      ev(3, 'permission.requested', { requestId: 'p-old2', tool: 'Bash', options: [] }),
      ev(4, 'budget.exceeded', { message: 'Budget exceeded', metric: 'usd', current: 5.88, limit: 5 }),
      ev(5, 'task.state_changed', { from: 'running', to: 'paused', reason: 'budget_exceeded: usd' }),
    ];
    /** A core that answers events.subscribe {sinceSeq: 0} by sending `history` first, then its answer. */
    const core = (opts: { tasks: TaskRecord[]; lastSeq?: number }) => {
      const subscribes: unknown[] = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: { sinceSeq?: number } };
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: opts.tasks } });
        }
        if (msg.method === 'events.subscribe') {
          subscribes.push(msg.params);
          for (const e of history) bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'event', params: e });
          bridge.simulateHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { subscriptionId: 's', ...(opts.lastSeq !== undefined ? { lastSeq: opts.lastSeq } : {}) },
          });
        }
      });
      return subscribes;
    };

    it('opening onto a paused task with no live events replays the history: pause info set, no notice', async () => {
      core({ tasks: [{ ...sampleTask, state: 'paused' }], lastSeq: 5 });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123']).toEqual({
        reason: 'budget_exceeded: usd',
        metric: 'usd',
        current: 5.88,
        limit: 5,
      });
      const s = store.getState();
      expect(s.notices).toEqual([]);
      expect(s.pendingPermissionRequest).toBeNull();
      expect(s.lastSeq).toBe(5);
    });

    it('a live event after that replay still creates its notice', async () => {
      core({ tasks: [{ ...sampleTask, state: 'paused' }], lastSeq: 5 });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123']?.metric).toBe('usd');
      bridge.simulateHostMessage({
        jsonrpc: '2.0',
        method: 'event',
        params: ev(6, 'budget.warning', { message: 'live warning' }),
      });
      await expect.poll(() => store.getState().notices.map((n) => n.text)).toEqual(['live warning']);
      expect(store.getState().lastSeq).toBe(6);
    });

    it('a live event delivered during the replay, above lastSeq, still creates its notice', async () => {
      history.push(ev(6, 'budget.warning', { message: 'live during replay' }));
      try {
        core({ tasks: [{ ...sampleTask, state: 'paused' }], lastSeq: 5 });
        await store.getState().fetchTasks();
        await expect.poll(() => store.getState().notices.map((n) => n.text)).toEqual(['live during replay']);
        expect(store.getState().pauses['t-123']?.metric).toBe('usd');
      } finally {
        history.pop();
      }
    });

    it('an older core without lastSeq: everything sent before the answer is history', async () => {
      core({ tasks: [{ ...sampleTask, state: 'paused' }] });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123']?.metric).toBe('usd');
      expect(store.getState().notices).toEqual([]);
      expect(store.getState().lastSeq).toBe(5);
    });

    it('an event committed while the replay request was on its way arrives twice and stays live (fix round 1)', async () => {
      // seq 3 was committed after the board sent events.subscribe and before the core handled it: the core pushes it
      // live first, then replays it again with the history, and it is at or below lastSeq.
      const replay: CoreEvent[] = [
        ev(1, 'budget.warning', { message: 'old warning' }),
        ev(2, 'task.state_changed', { from: 'running', to: 'paused', reason: 'user pause' }),
        ev(3, 'budget.warning', { message: 'live warning' }),
      ];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number };
        if (msg.method === 'task.list') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: [{ ...sampleTask, state: 'paused' }] } });
        }
        if (msg.method === 'events.subscribe') {
          bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'event', params: replay[2] });
          for (const e of replay) bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'event', params: e });
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 's', lastSeq: 3 } });
        }
      });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().notices.map((n) => n.text)).toEqual(['live warning']);
      expect(store.getState().pauses['t-123']).toEqual({ reason: 'user pause' });
      expect(store.getState().lastSeq).toBe(3);
    });

    it('a paused task seen after the replay is done does not wait for pause info forever (M1)', async () => {
      let tasks: TaskRecord[] = [{ ...sampleTask, state: 'paused' }];
      const subscribes: unknown[] = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number; params?: unknown };
        if (msg.method === 'task.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: tasks } });
        if (msg.method === 'events.subscribe') {
          subscribes.push(msg.params);
          bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { subscriptionId: 's', lastSeq: 0 } });
        }
      });
      await store.getState().fetchTasks();
      await expect.poll(() => store.getState().pauses['t-123']).toEqual({});
      // A second task paused while the board missed its pause event.
      tasks = [...tasks, { ...sampleTask, id: 't-456', state: 'paused' }];
      await store.getState().fetchTasks();
      expect(store.getState().pauses['t-456']).toEqual({});
      expect(subscribes).toHaveLength(1);
    });

    it('agent.health_changed updates the agent on the Agents screen live, with its download progress (M2)', async () => {
      store.setState({
        agents: [
          { id: 'claude', health: { ready: true, installed: true, authenticated: 'unknown' } },
          { id: 'other', health: { ready: true, installed: true, authenticated: 'unknown' } },
        ] as never,
      });
      const health = {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: 'Downloading Claude Code… 42%',
        installOnLaunch: true,
      };
      await store.getState().handleEvent(ev(10, 'agent.health_changed', { agentId: 'claude', health }, null));
      const agents = store.getState().agents;
      expect(agents.find((a) => a.id === 'claude')?.health).toEqual(health);
      expect(agents.find((a) => a.id === 'other')?.health.ready).toBe(true);
    });
  });

  describe('a core that keeps crashing (P2.19 fix round 1)', () => {
    it('keeps the crash and its error from the connection message, and forgets them once connected', () => {
      bridge.simulateHostMessage({
        jsonrpc: '2.0',
        method: 'connection',
        params: { connected: false, crashed: true, error: 'closed 0 s after connecting' },
      });
      expect(store.getState().connected).toBe(false);
      expect(store.getState().coreCrash).toEqual({ error: 'closed 0 s after connecting' });
      bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: false } });
      expect(store.getState().coreCrash).toBeNull();
      bridge.simulateHostMessage({
        jsonrpc: '2.0',
        method: 'connection',
        params: { connected: false, crashed: true, error: 'again' },
      });
      bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: true } });
      expect(store.getState().coreCrash).toBeNull();
    });

    it('Retry asks the host to restart the core when it keeps crashing, and refetches once connected', async () => {
      const sent: Array<string | undefined> = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number };
        sent.push(msg.method);
        if (msg.method === 'task.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: [] } });
        if (msg.method === 'agents.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: [] });
      });
      let retried = 0;
      bridge.setIdeHandler('ide.retryCore', () => {
        retried++;
        // The host restarts the core; CoreManager then reports it connected.
        bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: true } });
        return { retried: true };
      });
      bridge.simulateHostMessage({
        jsonrpc: '2.0',
        method: 'connection',
        params: { connected: false, crashed: true, error: 'boom' },
      });
      await store.getState().retryConnection();
      expect(retried).toBe(1);
      expect(store.getState().connected).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(sent).toEqual(expect.arrayContaining(['task.list', 'agents.list']));
    });

    it('Retry without a crash just refetches the tasks', async () => {
      const sent: Array<string | undefined> = [];
      bridge.onHostReceive((raw) => {
        const msg = raw as { method?: string; id?: number };
        sent.push(msg.method);
        if (msg.method === 'task.list') bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: { items: [] } });
      });
      let retried = 0;
      bridge.setIdeHandler('ide.retryCore', () => {
        retried++;
        return { retried: false };
      });
      bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'connection', params: { connected: false } });
      await store.getState().retryConnection();
      expect(retried).toBe(0);
      expect(sent).toEqual(['task.list']);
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

describe('task prefill from the host (P3.5)', () => {
  function setup() {
    const bridge = createMockBridge();
    const store = createOrchestraStore({ client: new WebUiRpcClient(bridge), bridge });
    return { bridge, store };
  }

  it('host.prefillTask opens the create screen with the description', () => {
    const { bridge, store } = setup();
    bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'host.prefillTask', params: { description: 'Fix it' } });
    expect(store.getState().currentScreen).toBe('create');
    expect(store.getState().taskPrefill?.description).toBe('Fix it');
  });

  it('a second prefill replaces the first and gets a new key', () => {
    const { store } = setup();
    store.getState().prefillTask('one');
    const first = store.getState().taskPrefill;
    store.getState().prefillTask('two');
    expect(store.getState().taskPrefill?.description).toBe('two');
    expect(store.getState().taskPrefill?.key).not.toBe(first?.key);
  });

  it('navigating clears the prefill, so New Task opens an empty form', () => {
    const { store } = setup();
    store.getState().prefillTask('Fix it');
    store.getState().navigate('board');
    store.getState().navigate('create');
    expect(store.getState().taskPrefill).toBeNull();
  });

  it('ignores a malformed prefill', () => {
    const { bridge, store } = setup();
    bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'host.prefillTask', params: { description: 42 } });
    expect(store.getState().currentScreen).toBe('board');
    expect(store.getState().taskPrefill).toBeNull();
  });
});

describe('task screen, live progress and continue (P4.9)', () => {
  type Handler = (params: Record<string, unknown>) => unknown;
  let release!: () => void;
  const task: TaskRecord = {
    id: 't-1',
    title: 'T',
    description: 'd',
    state: 'running',
    mode: 'auto',
    baseCommit: 'c0',
    integrationBranch: 'orchestra/t-1',
    createdAt: 1,
    updatedAt: 1,
    progress: {
      step: 'implement',
      subtasks: [
        {
          subtaskId: 's-1',
          key: 'S1',
          state: 'in_progress',
          run: { runId: 'r-1', kind: 'implement', agentId: 'claude', state: 'running' },
        },
      ],
    },
  };
  const detail: TaskDetail = { task, plans: [], subtasks: [], runs: [], reviews: [] };
  const ev = (seq: number, type: CoreEvent['type'], payload: unknown, extra: Partial<CoreEvent> = {}): CoreEvent => ({
    seq,
    taskId: 't-1',
    type,
    ts: 5_000 + seq,
    payload,
    ...extra,
  });

  /** A core answering by method; a handler may throw `{ code, message, data }` to answer an error. */
  function setup(handlers: Record<string, Handler>) {
    const bridge = createMockBridge();
    const client = new WebUiRpcClient(bridge);
    const store = createOrchestraStore({ client, bridge });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    bridge.onHostReceive((raw) => {
      const msg = raw as { method?: string; id?: string; params?: Record<string, unknown> };
      if (!msg.method) return;
      calls.push({ method: msg.method, params: msg.params ?? {} });
      const handler =
        handlers[msg.method] ??
        (msg.method === 'task.get' ? () => detail : msg.method === 'diff.list' ? () => [] : () => null);
      Promise.resolve()
        .then(() => handler(msg.params ?? {}))
        .then(
          (result) => bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result }),
          (error) => bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, error }),
        );
    });
    return { bridge, store, calls };
  }
  const send = (bridge: MockHostBridge, e: CoreEvent) =>
    bridge.simulateHostMessage({ jsonrpc: '2.0', method: 'event', params: e });
  const throwRpc = (code: number, message: string, data?: unknown) => () => {
    throw { code, message, data };
  };

  it('openTask pages task.events into detail', async () => {
    const first = [ev(1, 'run.started', {}), ev(2, 'run.ended', {})];
    const second = [ev(3, 'task.state_changed', { to: 'completed' })];
    const { store, calls } = setup({
      'task.events': (p) =>
        p['afterSeq'] === undefined ? { events: first, nextSeq: 2 } : { events: second, nextSeq: null },
    });
    await store.getState().openTask('t-1');
    const s = store.getState();
    expect(s.activeTaskId).toBe('t-1');
    expect(s.currentScreen).toBe('task');
    expect(s.detail).toEqual({ taskId: 't-1', events: [...first, ...second], loading: false, legacy: false });
    expect(calls.filter((c) => c.method === 'task.events').map((c) => c.params['afterSeq'])).toEqual([undefined, 2]);
    expect(calls.some((c) => c.method === 'events.subscribe')).toBe(false);
  });

  it.each([
    ['a -32601 error', throwRpc(-32601, 'Method not found')],
    ['a null answer (older core)', () => null],
    ['a malformed answer', () => ({ events: 'nope' })],
  ])('openTask on an older core falls back (legacy): %s', async (_name, handler) => {
    const { store } = setup({ 'task.events': handler });
    await store.getState().openTask('t-1');
    expect(store.getState().detail).toEqual({ taskId: 't-1', events: [], loading: false, legacy: true });
    expect(store.getState().activeTask?.task.id).toBe('t-1');
  });

  it('openTask rethrows another error and stops loading', async () => {
    const { store } = setup({ 'task.events': throwRpc(-32002, 'task not found') });
    await expect(store.getState().openTask('t-1')).rejects.toThrow('task not found');
    expect(store.getState().detail).toMatchObject({ taskId: 't-1', loading: false, legacy: false });
  });

  it('live events for the open task are appended once', async () => {
    const { bridge, store } = setup({ 'task.events': () => ({ events: [ev(1, 'run.started', {})], nextSeq: null }) });
    await store.getState().openTask('t-1');
    const live = ev(2, 'run.output', { kind: 'message', channel: 'answer', text: 'hi' }, { runId: 'r-1' });
    send(bridge, live);
    send(bridge, live);
    send(bridge, ev(1, 'run.started', {})); // a replay of what the page already held
    send(bridge, ev(3, 'run.output', { kind: 'message', channel: 'answer', text: 'x' }, { taskId: 't-other' }));
    await expect.poll(() => store.getState().lastSeq).toBe(3);
    expect(store.getState().detail?.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('keeps live events that arrive while the pages load', async () => {
    const gate = new Promise<void>((r) => (release = r));
    const { bridge, store } = setup({
      'task.events': async () => {
        await gate;
        return { events: [ev(1, 'run.started', {})], nextSeq: null };
      },
    });
    const opened = store.getState().openTask('t-1');
    await expect.poll(() => store.getState().currentScreen).toBe('task');
    send(bridge, ev(2, 'run.ended', { state: 'succeeded' }));
    await expect.poll(() => store.getState().lastSeq).toBe(2);
    release();
    await opened;
    expect(store.getState().detail?.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('a late task.get does not pull the user back to the task screen after they navigated elsewhere', async () => {
    const gate = new Promise<void>((r) => (release = r));
    const { store, calls } = setup({
      'task.get': async () => {
        await gate;
        return detail;
      },
      'task.events': () => ({ events: [ev(1, 'run.started', {})], nextSeq: null }),
    });
    const opened = store.getState().openTask('t-1');
    await expect.poll(() => calls.some((c) => c.method === 'task.get')).toBe(true);
    expect(store.getState().currentScreen).toBe('board');
    store.getState().navigate('agents');
    release();
    await opened;
    expect(store.getState().currentScreen).toBe('agents');
    expect(store.getState().detail).toBeNull();
    expect(calls.some((c) => c.method === 'task.events')).toBe(false);
  });

  it('a late task.get of a card click does not undo a screen change the host asked for meanwhile', async () => {
    const gate = new Promise<void>((r) => (release = r));
    const { store, calls } = setup({
      'task.get': async (p) => {
        if (p['taskId'] === 't-1') await gate;
        return { ...detail, task: { ...detail.task, id: p['taskId'] as string } };
      },
      'task.events': () => ({ events: [], nextSeq: null }),
    });
    const opened = store.getState().openTask('t-1');
    await expect.poll(() => calls.some((c) => c.method === 'task.get')).toBe(true);
    // ui.reveal from the MCP while the card's task.get is under way.
    await store.getState().handleEvent({
      seq: 0,
      taskId: 't-2',
      type: 'ui.reveal_requested',
      ts: 1,
      payload: { taskId: 't-2', view: 'plan' },
    });
    expect(store.getState().currentScreen).toBe('plan');
    release();
    await opened;
    expect(store.getState().currentScreen).toBe('plan');
    expect(store.getState().detail).toBeNull();
    // The plan screen keeps the task the host revealed.
    expect(store.getState().activeTask?.task.id).toBe('t-2');
    expect(calls.some((c) => c.method === 'task.events')).toBe(false);
  });

  it('a late task.get of an older card click does not replace the newer one', async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((r) => (releaseFirst = r));
    const { store } = setup({
      'task.get': async (p) => {
        if (p['taskId'] === 't-1') await first;
        return { ...detail, task: { ...detail.task, id: p['taskId'] as string } };
      },
      'task.events': () => ({ events: [], nextSeq: null }),
    });
    const older = store.getState().openTask('t-1');
    await store.getState().openTask('t-2');
    releaseFirst();
    await older;
    expect(store.getState().currentScreen).toBe('task');
    expect(store.getState().detail?.taskId).toBe('t-2');
  });

  it('leaving the task screen drops detail', async () => {
    const { store } = setup({ 'task.events': () => ({ events: [], nextSeq: null }) });
    await store.getState().openTask('t-1');
    expect(store.getState().detail).not.toBeNull();
    store.getState().navigate('board');
    expect(store.getState().detail).toBeNull();
  });

  it('every way onto the task screen loads the log of the active task (P4.11)', async () => {
    const page = { events: [ev(1, 'run.started', { kind: 'plan', agentId: 'claude' }, { runId: 'r-p' })], nextSeq: null };
    const created = setup({ 'task.create': () => ({ taskId: 't-1' }), 'task.events': () => page });
    await created.store.getState().createTask({ title: 'T', description: 'd', mode: 'auto' });
    expect(created.store.getState().currentScreen).toBe('task');
    expect(created.store.getState().detail).toMatchObject({ taskId: 't-1', loading: false, events: page.events });

    // A step-mode task opens the plan screen: no log is loaded for it.
    const stepped = setup({ 'task.create': () => ({ taskId: 't-1' }), 'task.events': () => page });
    await stepped.store.getState().createTask({ title: 'T', description: 'd', mode: 'step' });
    expect(stepped.store.getState().currentScreen).toBe('plan');
    expect(stepped.store.getState().detail).toBeNull();

    const approved = setup({ 'plan.approve': () => ({}), 'task.events': () => page });
    await approved.store.getState().approvePlan('t-1', 1);
    expect(approved.store.getState().currentScreen).toBe('task');
    expect(approved.store.getState().detail).toMatchObject({ taskId: 't-1', events: page.events });

    const revealed = setup({ 'task.events': () => page });
    await revealed.store.getState().handleEvent({
      seq: 0,
      taskId: 't-1',
      type: 'ui.reveal_requested',
      ts: 1,
      payload: { taskId: 't-1', view: 'timeline' },
    });
    expect(revealed.store.getState().currentScreen).toBe('task');
    expect(revealed.store.getState().detail).toMatchObject({ taskId: 't-1', events: page.events });
  });

  it('showPermission brings back the prompt of a request found in the log (P4.11)', async () => {
    const options = [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }];
    const requested = ev(
      1,
      'permission.requested',
      { requestId: 'q-1', tool: 'terminal', detail: { command: 'npm install' }, options },
      { runId: 'r-1' },
    );
    const { store } = setup({ 'task.events': () => ({ events: [requested], nextSeq: null }) });
    await store.getState().openTask('t-1');
    // The board missed the live event (the screen was opened later), so no prompt is up.
    expect(store.getState().pendingPermissionRequest).toBeNull();
    store.getState().showPermission('q-1');
    expect(store.getState().pendingPermissionRequest).toMatchObject({
      requestId: 'q-1',
      tool: 'terminal',
      command: 'npm install',
      options,
    });
    store.setState({ pendingPermissionRequest: null });
    store.getState().showPermission('q-unknown');
    expect(store.getState().pendingPermissionRequest).toBeNull();
  });

  it('a review or a fix round of the open task fetches it again, once, and only that task (fix round 1, I3)', async () => {
    const { bridge, store, calls } = setup({ 'task.events': () => ({ events: [], nextSeq: null }) });
    const gets = () => calls.filter((c) => c.method === 'task.get').length;
    const review = (seq: number, taskId: string) =>
      ev(seq, 'review.completed', { reviewId: `rv-${seq}`, subtaskId: 's-1', round: 0, verdict: 'request_changes', issues: 2 }, { taskId, runId: 'r-1' });
    const moved = (seq: number, to: string) => ev(seq, 'subtask.state_changed', { subtaskId: 's-1', from: 'in_review', to });

    // Off the task screen nothing is fetched.
    send(bridge, review(1, 't-1'));
    await expect.poll(() => store.getState().lastSeq).toBe(1);
    expect(gets()).toBe(0);

    await store.getState().openTask('t-1');
    expect(gets()).toBe(1);
    send(bridge, review(2, 't-1'));
    await expect.poll(gets).toBe(2);
    send(bridge, moved(3, 'changes_requested'));
    await expect.poll(gets).toBe(3);
    // Another task, or any other subtask move, fetches nothing.
    send(bridge, review(4, 't-other'));
    send(bridge, moved(5, 'in_progress'));
    await expect.poll(() => store.getState().lastSeq).toBe(5);
    // A review and its fix round in one burst: one fetch in flight, one more after it.
    send(bridge, review(6, 't-1'));
    send(bridge, moved(7, 'changes_requested'));
    send(bridge, moved(8, 'changes_requested'));
    await expect.poll(gets).toBe(5);
    // The refetch does not feed itself.
    await new Promise((r) => setTimeout(r, 30));
    expect(gets()).toBe(5);
  });

  it("run.output updates the card's last activity", async () => {
    const { bridge, store } = setup({ 'task.list': () => ({ items: [task], nextCursor: null }) });
    await store.getState().fetchTasks();
    send(bridge, ev(1, 'run.output', { kind: 'thought', text: 'hmm' }, { runId: 'r-1' }));
    send(bridge, ev(2, 'run.output', { kind: 'tool_call', title: 'Edit', paths: ['src/a.ts'] }, { runId: 'r-1' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.subtasks[0]?.last).toEqual({
      kind: 'tool_call',
      text: 'Edit src/a.ts',
      ts: 5_002,
    });
    send(
      bridge,
      ev(3, 'run.output', { kind: 'message', channel: 'answer', text: `\nDone ${'x'.repeat(200)}` }, { runId: 'r-1' }),
    );
    await expect.poll(() => store.getState().tasks[0]?.progress?.subtasks[0]?.last?.kind).toBe('message');
    const last = store.getState().tasks[0]!.progress!.subtasks[0]!.last!;
    expect(Array.from(last.text)).toHaveLength(160);
    expect(last.text.endsWith('…')).toBe(true);
    // An output of a run the card does not show, or of another task, is ignored.
    send(bridge, ev(4, 'run.output', { kind: 'tool_call', title: 'Other' }, { runId: 'r-9' }));
    send(bridge, ev(5, 'run.output', { kind: 'tool_call', title: 'Other' }, { runId: 'r-1', taskId: 't-zzz' }));
    await expect.poll(() => store.getState().lastSeq).toBe(5);
    expect(store.getState().tasks[0]!.progress!.subtasks[0]!.last!.kind).toBe('message');
  });

  it("run.started and run.ended update the card's run; a task-level run goes to taskRun", async () => {
    const { bridge, store } = setup({ 'task.list': () => ({ items: [task], nextCursor: null }) });
    await store.getState().fetchTasks();
    send(bridge, ev(1, 'run.started', { kind: 'review', agentId: 'codex', subtaskId: 's-1' }, { runId: 'r-2' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.subtasks[0]?.run?.runId).toBe('r-2');
    expect(store.getState().tasks[0]!.progress!.subtasks[0]!.run).toEqual({
      runId: 'r-2',
      kind: 'review',
      agentId: 'codex',
      state: 'running',
    });
    send(bridge, ev(2, 'run.ended', { state: 'succeeded' }, { runId: 'r-2' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.subtasks[0]?.run?.state).toBe('succeeded');
    send(bridge, ev(3, 'run.started', { kind: 'integrate_fix', agentId: 'claude' }, { runId: 'r-3' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.taskRun?.runId).toBe('r-3');
    send(bridge, ev(4, 'run.output', { kind: 'tool_call', title: 'Bash npm test' }, { runId: 'r-3' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.taskLast?.text).toBe('Bash npm test');
  });

  it('subtask and task state changes update the card', async () => {
    const { bridge, store } = setup({ 'task.list': () => ({ items: [task], nextCursor: null }) });
    await store.getState().fetchTasks();
    send(bridge, ev(1, 'subtask.state_changed', { subtaskId: 's-1', key: 'S1', from: 'in_progress', to: 'in_review' }));
    send(bridge, ev(2, 'subtask.state_changed', { subtaskId: 's-2', key: 'S2', from: 'pending', to: 'ready' }));
    await expect
      .poll(() => store.getState().tasks[0]?.progress?.subtasks.map((s) => `${s.key}:${s.state}`))
      .toEqual(['S1:in_review', 'S2:ready']);
    send(bridge, ev(3, 'task.state_changed', { from: 'running', to: 'integrating' }));
    await expect.poll(() => store.getState().tasks[0]?.progress?.step).toBe('integrate');
    send(bridge, ev(4, 'task.state_changed', { from: 'integrating', to: 'failed', reason: 'main_repo_modified' }));
    await expect.poll(() => store.getState().tasks[0]?.state).toBe('failed');
    expect(store.getState().tasks[0]).toMatchObject({
      failedFrom: 'integrating',
      failedReason: 'main_repo_modified',
      progress: { step: 'integrate' },
    });
    send(bridge, ev(5, 'task.state_changed', { from: 'failed', to: 'integrating' }));
    await expect.poll(() => store.getState().tasks[0]?.state).toBe('integrating');
    expect(store.getState().tasks[0]!.failedFrom).toBeUndefined();
    expect(store.getState().tasks[0]!.failedReason).toBeUndefined();
  });

  it('refetches the tasks when a task fails from an origin it cannot know (paused before the board connected)', async () => {
    const paused: TaskRecord = { ...task, state: 'paused', progress: { step: 'implement', subtasks: [] } };
    const healed: TaskRecord = {
      ...task,
      state: 'failed',
      failedFrom: 'running',
      failedReason: 'main_repo_modified',
      progress: { step: 'implement', subtasks: [] },
    };
    let listed = 0;
    const { bridge, store, calls } = setup({
      'task.list': () => ({ items: [listed++ === 0 ? paused : healed], nextCursor: null }),
      'events.subscribe': () => ({ lastSeq: 0 }),
    });
    await store.getState().fetchTasks();
    // The pause replay of a paused task shown at connect time ends before the failure arrives.
    await expect.poll(() => store.getState().pauses['t-1']).toEqual({});
    const lists = () => calls.filter((c) => c.method === 'task.list').length;
    const before = lists();
    send(bridge, ev(10, 'task.state_changed', { from: 'paused', to: 'failed', reason: 'main_repo_modified' }));
    await expect.poll(() => store.getState().tasks[0]?.failedFrom).toBe('running');
    expect(lists()).toBe(before + 1);
    expect(store.getState().tasks[0]!.failedReason).toBe('main_repo_modified');
  });

  it('does not refetch when the failure origin is known', async () => {
    const { bridge, store, calls } = setup({ 'task.list': () => ({ items: [task], nextCursor: null }) });
    await store.getState().fetchTasks();
    send(bridge, ev(10, 'task.state_changed', { from: 'running', to: 'failed', reason: 'x' }));
    await expect.poll(() => store.getState().tasks[0]?.failedFrom).toBe('running');
    expect(calls.filter((c) => c.method === 'task.list')).toHaveLength(1);
  });

  it('a task from an older core without progress stays without it', async () => {
    const plain: TaskRecord = { ...task };
    delete plain.progress;
    const { bridge, store } = setup({ 'task.list': () => ({ items: [plain], nextCursor: null }) });
    await store.getState().fetchTasks();
    send(bridge, ev(1, 'run.started', { kind: 'implement', agentId: 'claude', subtaskId: 's-1' }, { runId: 'r-2' }));
    send(bridge, ev(2, 'task.state_changed', { from: 'running', to: 'integrating' }));
    await expect.poll(() => store.getState().tasks[0]?.state).toBe('integrating');
    expect(store.getState().tasks[0]!.progress).toBeUndefined();
  });

  describe('continueTask', () => {
    it('resolves ok and sends the options', async () => {
      const { store, calls } = setup({});
      const res = await store
        .getState()
        .continueTask('t-1', { plannerAgent: 'claude', confirmMainRepo: true, budget: { maxUsd: 9 } });
      expect(res).toEqual({ ok: true });
      expect(calls.find((c) => c.method === 'task.continue')!.params).toEqual({
        taskId: 't-1',
        plannerAgent: 'claude',
        confirmMainRepo: true,
        budget: { maxUsd: 9 },
      });
      expect(store.getState().notices).toEqual([]);
    });

    it('sends clearModels (P5.10)', async () => {
      const { store, calls } = setup({});
      await store.getState().continueTask('t-1', { clearModels: ['review'] });
      expect(calls.find((c) => c.method === 'task.continue')!.params).toEqual({
        taskId: 't-1',
        clearModels: ['review'],
      });
    });

    it('maps confirm_main_repo, with or without the file list', async () => {
      const a = setup({ 'task.continue': throwRpc(-32602, 'confirm_main_repo', { changedFiles: ['a.ts', 'b.ts'] }) });
      expect(await a.store.getState().continueTask('t-1')).toEqual({
        ok: false,
        need: 'confirm_main_repo',
        changedFiles: ['a.ts', 'b.ts'],
      });
      const b = setup({
        'task.continue': throwRpc(-32602, 'confirm_main_repo', { changedFiles: [], changedFilesUnknown: true }),
      });
      expect(await b.store.getState().continueTask('t-1')).toEqual({
        ok: false,
        need: 'confirm_main_repo',
        changedFiles: [],
        changedFilesUnknown: true,
      });
    });

    it('maps budget_exceeded and missing_branches', async () => {
      const a = setup({ 'task.continue': throwRpc(-32602, 'budget_exceeded', { metric: 'usd', current: 5.5, limit: 5 }) });
      expect(await a.store.getState().continueTask('t-1')).toEqual({
        ok: false,
        need: 'budget',
        metric: 'usd',
        current: 5.5,
        limit: 5,
      });
      const b = setup({ 'task.continue': throwRpc(-32003, 'missing_branches', { branches: ['orchestra/t-1/S1'] }) });
      expect(await b.store.getState().continueTask('t-1')).toEqual({
        ok: false,
        need: 'missing_branches',
        branches: ['orchestra/t-1/S1'],
      });
      expect(a.store.getState().notices).toEqual([]);
    });

    it('any other error raises an action_failed notice and rethrows', async () => {
      const { store } = setup({ 'task.continue': throwRpc(-32003, 'task t-1 is not failed') });
      await expect(store.getState().continueTask('t-1')).rejects.toThrow('task t-1 is not failed');
      expect(store.getState().notices).toEqual([
        expect.objectContaining({ kind: 'action_failed', text: 'task t-1 is not failed' }),
      ]);
    });
  });

  describe('agent and model picker (P4.13)', () => {
    it('create sends plannerAgent and models', async () => {
      const { store, calls } = setup({ 'task.create': () => ({ taskId: 't-1' }) });
      await store.getState().createTask({
        title: 'T',
        description: 'd',
        mode: 'auto',
        plannerAgent: 'claude',
        models: { plan: { agent: 'claude', model: 'opus' }, implement: { agent: 'codex', model: 'gpt-x' } },
      });
      expect(calls.find((c) => c.method === 'task.create')!.params).toMatchObject({
        plannerAgent: 'claude',
        models: { plan: { agent: 'claude', model: 'opus' }, implement: { agent: 'codex', model: 'gpt-x' } },
      });
    });

    it('fetchForecast asks plan.forecast and returns its rows', async () => {
      const rows = [{ key: 'S1', complexity: 'low', tier: 'fast', model: 'haiku', modelSource: 'auto' }];
      const { store, calls } = setup({ 'plan.forecast': () => rows });
      expect(await store.getState().fetchForecast('t-1', 2)).toEqual(rows);
      expect(calls.find((c) => c.method === 'plan.forecast')!.params).toEqual({ taskId: 't-1', version: 2 });
    });

    it('fetchForecast is empty on an older core (null or method not found)', async () => {
      const old = setup({});
      expect(await old.store.getState().fetchForecast('t-1', 1)).toEqual([]);
      const missing = setup({ 'plan.forecast': throwRpc(-32601, 'Method not found') });
      expect(await missing.store.getState().fetchForecast('t-1', 1)).toEqual([]);
      expect(missing.store.getState().error).toBeNull();
    });
  });
});
