import { createStore } from 'zustand/vanilla';
import type {
  CoreEvent,
  DiffEntry,
  PlanV1,
  ReviewDecision,
  SubtaskState,
  TaskBudget,
  TaskMode,
  TaskState,
  UiView,
} from '@orchestra/protocol';
import type { HostBridge } from '../bridge/types.ts';
import type { WebUiRpcClient } from '../bridge/rpc-client.ts';
import type { BudgetMetric, OrchestraState, PauseInfo, ScreenType } from './types.ts';

const BUDGET_METRICS: readonly BudgetMetric[] = ['usd', 'tokens', 'duration'];

function asBudgetMetric(value: unknown): BudgetMetric | undefined {
  return BUDGET_METRICS.includes(value as BudgetMetric) ? (value as BudgetMetric) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The budget numbers of a `budget.exceeded` or `task.state_changed` payload, without the unset ones. */
function budgetNumbers(payload: Record<string, unknown>): Omit<PauseInfo, 'reason'> {
  const metric = asBudgetMetric(payload['metric']);
  const current = finite(payload['current']);
  const limit = finite(payload['limit']);
  return {
    ...(metric ? { metric } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/**
 * Pause info from a `task.state_changed` to `paused`. The core puts `metric`/`current`/`limit` on a budget pause; if
 * they are missing, the numbers of the `budget.exceeded` just before it (kept in `previous`) are used, but only for a
 * budget reason, so a user pause never inherits an old budget pause.
 */
function pauseInfoOf(payload: Record<string, unknown>, previous: PauseInfo | undefined): PauseInfo {
  const reason = typeof payload['reason'] === 'string' ? payload['reason'] : undefined;
  const own = budgetNumbers(payload);
  const isBudget = own.metric !== undefined || reason?.startsWith('budget_exceeded') === true;
  if (!isBudget) return reason ? { reason } : {};
  const reasonMetric = asBudgetMetric(reason?.split(':')[1]?.trim());
  const metric = own.metric ?? reasonMetric;
  const inherited = previous && previous.metric === metric ? budgetNumbers(previous) : {};
  return { ...(reason ? { reason } : {}), ...inherited, ...own, ...(metric ? { metric } : {}) };
}

/** The command and path of a permission request, read as the core reads them (permission-broker.ts). */
function permissionTarget(payload: Record<string, unknown>): { command?: string; path?: string } {
  const asRecord = (v: unknown): Record<string, unknown> =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const detail = asRecord(payload['detail']);
  const raw = asRecord(detail['rawInput']);
  const locations = Array.isArray(detail['locations']) ? detail['locations'] : [];
  return {
    command: text(detail['command']) ?? text(raw['command']) ?? text(payload['command']),
    path: text(detail['path']) ?? text(asRecord(locations[0])['path']) ?? text(payload['path']),
  };
}

export type OrchestraStoreOptions = {
  client: WebUiRpcClient;
  bridge: HostBridge;
  /** Wait before retrying a failed pause-info replay. Default 500 ms. */
  pauseReplayRetryMs?: number;
};

export type OrchestraStoreInstance = ReturnType<typeof createOrchestraStore>;

/** Attempts at the pause-info replay (`events.subscribe {sinceSeq: 0}`) before giving up. */
const PAUSE_REPLAY_ATTEMPTS = 3;

export function createOrchestraStore(options: OrchestraStoreOptions) {
  const { client, bridge } = options;
  const retryMs = options.pauseReplayRetryMs ?? 500;
  /** Set once the core replayed the events a paused task with no pause info needs; never asked again. */
  let pauseReplayRequested = false;
  /** A pause-info replay is in flight (or waiting to retry). */
  let pauseReplayRunning = false;
  /**
   * Seq of the first event this board applied. Older events can only come from a replay of history: they may fill in
   * pause info but never show a notice or a modal again, nor override what live events said.
   */
  let firstSeq: number | undefined;
  /** Seqs already applied: a replay (or the same event delivered twice) changes nothing. */
  const applied = new Set<number>();
  /** Tasks whose state a live (not historical) event set. */
  const liveTasks = new Set<string>();
  /** Notices raised by the board itself (a failed action) use negative seqs, so they never meet an event's. */
  let localNoticeSeq = 0;

  /** Paused tasks still without pause info after the replay (or after giving up) resume without a budget. */
  const settleUnknownPauses = () => {
    store.setState((s) => {
      const missing = s.tasks.filter((t) => t.state === 'paused' && !s.pauses[t.id]);
      if (missing.length === 0) return {};
      return { pauses: { ...s.pauses, ...Object.fromEntries(missing.map((t) => [t.id, {}])) } };
    });
  };

  /** Asks the core for the events since 0; marked done only once that call succeeded, retried up to 3 times. */
  const requestPauseReplay = (attempt: number): void => {
    pauseReplayRunning = true;
    client
      .call('events.subscribe', { sinceSeq: 0 })
      .then(() => {
        // The core sends the missed events before this answer, so they have been applied by now.
        pauseReplayRequested = true;
        pauseReplayRunning = false;
        settleUnknownPauses();
      })
      .catch(() => {
        if (attempt + 1 >= PAUSE_REPLAY_ATTEMPTS) {
          pauseReplayRunning = false;
          pauseReplayRequested = true;
          settleUnknownPauses();
          return;
        }
        setTimeout(() => requestPauseReplay(attempt + 1), retryMs);
      });
  };

  const store = createStore<OrchestraState>((set, get) => ({
    connected: true,
    tasks: [],
    activeTaskId: null,
    activeTask: null,
    diffs: [],
    agents: [],
    pendingPermissionRequest: null,
    notices: [],
    pauses: {},
    lastSeq: 0,
    language: 'en',
    theme: 'dark',
    currentScreen: 'board',
    loading: false,
    error: null,

    setConnected: (connected) => set({ connected }),
    setLanguage: (lang) => set({ language: lang }),
    setTheme: (theme) => set({ theme }),
    navigate: (screen) => set({ currentScreen: screen }),
    dismissNotice: (seq) => set((s) => ({ notices: s.notices.filter((n) => n.seq !== seq) })),
    pushNotice: (kind, text) =>
      set((s) => ({ notices: [...s.notices, { kind, text, at: Date.now(), seq: --localNoticeSeq }] })),

    fetchTasks: async () => {
      set({ loading: true, error: null });
      try {
        const res = await client.call('task.list', { limit: 50 });
        set({ tasks: res.items, loading: false });
        // A board opened after a task paused never saw that pause, so it does not know why the task is paused
        // (and a budget pause needs a raised budget to resume). Ask the core to replay the history once.
        const { pauses } = get();
        const unexplained = res.items.some((t) => t.state === 'paused' && !pauses[t.id]);
        if (unexplained && !pauseReplayRequested && !pauseReplayRunning) requestPauseReplay(0);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
      }
    },

    selectTask: async (taskId: string) => {
      set({ activeTaskId: taskId, loading: true, error: null });
      try {
        const detail = await client.call('task.get', { taskId });
        let diffs: DiffEntry[] = [];
        try {
          diffs = await client.call('diff.list', { taskId });
        } catch {
          // ignore if branch diff not ready
        }
        set({ activeTask: detail, diffs, loading: false });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
      }
    },

    createTask: async (input: {
      title: string;
      description: string;
      mode: TaskMode;
      scope?: string[];
      plannerAgent?: string;
    }) => {
      set({ loading: true, error: null });
      try {
        const res = await client.call('task.create', {
          title: input.title,
          description: input.description,
          mode: input.mode,
          scope: input.scope,
          plannerAgent: input.plannerAgent,
        });
        await get().fetchTasks();
        await get().selectTask(res.taskId);
        set({ currentScreen: input.mode === 'step' ? 'plan' : 'activity', loading: false });
        return res.taskId;
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
        throw err;
      }
    },

    updatePlan: async (taskId: string, baseVersion: number, body: PlanV1) => {
      set({ loading: true, error: null });
      try {
        const res = await client.call('plan.update', { taskId, baseVersion, body });
        await get().selectTask(taskId);
        set({ loading: false });
        return res.version;
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
        throw err;
      }
    },

    approvePlan: async (taskId: string, version: number) => {
      set({ loading: true, error: null });
      try {
        await client.call('plan.approve', { taskId, version });
        await get().selectTask(taskId);
        set({ currentScreen: 'activity', loading: false });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
        throw err;
      }
    },

    decideReview: async (taskId: string, decision: ReviewDecision, feedback?: string) => {
      set({ loading: true, error: null });
      try {
        await client.call('review.decide', { taskId, decision, feedback });
        await get().selectTask(taskId);
        set({ currentScreen: 'board', loading: false });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
        throw err;
      }
    },

    controlTask: async (taskId: string, action: 'pause' | 'resume' | 'cancel', budget?: TaskBudget) => {
      try {
        if (action === 'pause') await client.call('task.pause', { taskId });
        else if (action === 'resume') await client.call('task.resume', budget ? { taskId, budget } : { taskId });
        else if (action === 'cancel') await client.call('task.cancel', { taskId });
        await get().selectTask(taskId);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    retrySubtask: async (subtaskId: string) => {
      try {
        const res = await client.call('subtask.retry', { subtaskId });
        const activeTaskId = get().activeTaskId;
        if (activeTaskId) await get().selectTask(activeTaskId);
        return res.runId;
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    skipSubtask: async (subtaskId: string, reason?: string) => {
      try {
        await client.call('subtask.skip', { subtaskId, reason: reason ?? 'user skipped' });
        const activeTaskId = get().activeTaskId;
        if (activeTaskId) await get().selectTask(activeTaskId);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    reassignSubtask: async (subtaskId: string, agentId: string) => {
      try {
        await client.call('subtask.reassign', { subtaskId, agentId });
        const activeTaskId = get().activeTaskId;
        if (activeTaskId) await get().selectTask(activeTaskId);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    cancelRun: async (runId: string) => {
      try {
        await client.call('run.cancel', { runId });
        const activeTaskId = get().activeTaskId;
        if (activeTaskId) await get().selectTask(activeTaskId);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    respondPermission: async (requestId: string, optionId: string) => {
      try {
        await client.call('permission.respond', { requestId, optionId });
        set({ pendingPermissionRequest: null });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    fetchAgents: async () => {
      try {
        const agents = await client.call('agents.list', {});
        set({ agents });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    },

    checkAgents: async () => {
      try {
        let agents = get().agents;
        if (agents.length === 0) {
          await get().fetchAgents();
          agents = get().agents;
        }
        for (const a of agents) {
          try {
            const health = await client.call('agents.check', { agentId: a.id });
            set((s) => ({
              agents: s.agents.map((ag) => (ag.id === a.id ? { ...ag, health } : ag)),
            }));
          } catch {
            // ignore per-agent check failure
          }
        }
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    },

    openFile: async (filePath: string, line?: number) => {
      await bridge.callIde('ide.openFile', { path: filePath, line });
    },

    openDiff: async (filePath: string, leftRef: string, rightRef: string, title?: string) => {
      await bridge.callIde('ide.openDiff', { path: filePath, leftRef, rightRef, title });
    },

    handleEvent: async (event: CoreEvent) => {
      const state = get();
      // seq 0 is the host's own reveal request, not a core event: always handled, never counted.
      const tracked = typeof event.seq === 'number' && event.seq > 0;
      let history = false;
      if (tracked) {
        if (applied.has(event.seq)) return;
        applied.add(event.seq);
        if (state.lastSeq === 0) {
          // The first event: the board starts from here. Its history is fetched (task.list), not replayed.
          firstSeq = event.seq;
        } else if (firstSeq !== undefined && event.seq < firstSeq) {
          history = true;
        } else if (event.seq > state.lastSeq + 1) {
          // Gap detected: request catch-up and resync state
          void client.call('events.subscribe', { sinceSeq: state.lastSeq }).catch(() => {});
          void get().fetchTasks();
          if (state.activeTaskId) {
            void get().selectTask(state.activeTaskId);
          }
        }
        if (event.seq > state.lastSeq) set({ lastSeq: event.seq });
      }

      if (history) {
        applyHistory(event);
        return;
      }

      switch (event.type) {
        case 'task.created': {
          void get().fetchTasks();
          break;
        }

        case 'task.state_changed': {
          // The core puts the task id on the event itself; the payload is { from, to, reason, ... }.
          const payload = event.payload as { taskId?: string; to: TaskState };
          const taskId = event.taskId ?? payload.taskId;
          if (taskId) liveTasks.add(taskId);
          // Replays come in seq order too, so the last event applied always leaves the current pause info.
          if (taskId) {
            set((s) => {
              const { [taskId]: previous, ...others } = s.pauses;
              return {
                pauses:
                  payload.to === 'paused'
                    ? { ...others, [taskId]: pauseInfoOf(event.payload as Record<string, unknown>, previous) }
                    : others,
              };
            });
          }
          set((s) => ({
            tasks: s.tasks.map((t) => (t.id === taskId ? { ...t, state: payload.to } : t)),
            activeTask:
              s.activeTask && s.activeTask.task.id === taskId
                ? { ...s.activeTask, task: { ...s.activeTask.task, state: payload.to } }
                : s.activeTask,
          }));
          break;
        }

        case 'subtask.state_changed': {
          const payload = event.payload as {
            taskId?: string;
            subtaskId: string;
            to: SubtaskState;
          };
          const taskId = event.taskId ?? payload.taskId;
          if (state.activeTask && state.activeTask.task.id === taskId) {
            set((s) => ({
              activeTask: s.activeTask
                ? {
                    ...s.activeTask,
                    subtasks: s.activeTask.subtasks.map((sub) =>
                      sub.id === payload.subtaskId ? { ...sub, state: payload.to } : sub,
                    ),
                  }
                : null,
            }));
          }
          break;
        }

        case 'permission.requested': {
          const payload = event.payload as {
            requestId?: string;
            id?: string;
            tool: string;
            detail?: { command?: string; path?: string; cwd?: string };
            command?: string;
            path?: string;
            options: Array<{ optionId: string; name: string; kind: string; duration: string }>;
          };
          const requestId = String(payload.requestId ?? payload.id ?? '');
          const { command, path } = permissionTarget(event.payload as Record<string, unknown>);
          set({
            pendingPermissionRequest: {
              requestId,
              tool: payload.tool,
              command,
              path,
              options: payload.options ?? [],
              expiresAt: Date.now() + 120_000,
            },
          });
          break;
        }

        case 'permission.resolved': {
          const payload = event.payload as {
            requestId?: string;
            decision?: string;
            decidedBy?: string;
            reason?: string;
          };
          if (
            state.pendingPermissionRequest &&
            payload.requestId &&
            state.pendingPermissionRequest.requestId === payload.requestId
          ) {
            set({ pendingPermissionRequest: null });
          }
          if (payload.decision === 'reject' && payload.decidedBy === 'policy') {
            const reasonText = payload.reason ? `: ${payload.reason}` : '';
            set((s) => ({
              notices: [
                ...s.notices,
                {
                  kind: 'permission_rejected',
                  text: `Permission rejected by policy${reasonText}`,
                  at: event.ts,
                  seq: event.seq,
                },
              ],
            }));
          }
          break;
        }

        case 'budget.warning': {
          const payload = event.payload as { message?: string } | undefined;
          const text = payload?.message ?? 'Budget warning';
          set((s) => ({
            notices: [...s.notices, { kind: 'budget_warning', text, at: event.ts, seq: event.seq }],
          }));
          break;
        }

        case 'budget.exceeded': {
          const payload = event.payload as { message?: string } | undefined;
          const taskId = event.taskId;
          // The task.state_changed to paused follows; it keeps these numbers if it lacks its own.
          if (taskId && payload) {
            const numbers = budgetNumbers(payload as Record<string, unknown>);
            if (numbers.metric) {
              set((s) => ({ pauses: { ...s.pauses, [taskId]: { ...s.pauses[taskId], ...numbers } } }));
            }
          }
          const text = payload?.message ?? 'Budget exceeded';
          set((s) => ({
            notices: [...s.notices, { kind: 'budget_exceeded', text, at: event.ts, seq: event.seq }],
          }));
          break;
        }

        case 'ui.reveal_requested': {
          const payload = event.payload as { taskId: string; view: UiView };
          const screenMap: Record<UiView, ScreenType> = {
            board: 'board',
            plan: 'plan',
            timeline: 'activity',
            diff: 'result',
          };
          await get().selectTask(payload.taskId);
          set({ currentScreen: screenMap[payload.view] ?? 'board' });
          break;
        }

        default:
          break;
      }
    },
  }));

  /**
   * An event older than the first one this board saw, replayed for pause info: only the pause info of tasks no live
   * event has spoken about yet is taken from it. No notice, modal, reveal or task state comes from history.
   */
  function applyHistory(event: CoreEvent): void {
    const taskId = event.taskId;
    if (!taskId || liveTasks.has(taskId)) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === 'task.state_changed') {
      store.setState((s) => {
        const { [taskId]: previous, ...others } = s.pauses;
        return {
          pauses: payload['to'] === 'paused' ? { ...others, [taskId]: pauseInfoOf(payload, previous) } : others,
        };
      });
    } else if (event.type === 'budget.exceeded') {
      const numbers = budgetNumbers(payload);
      if (numbers.metric) {
        store.setState((s) => ({ pauses: { ...s.pauses, [taskId]: { ...s.pauses[taskId], ...numbers } } }));
      }
    }
  }

  // Auto attach to event listener on client
  client.onEvent((event) => {
    void store.getState().handleEvent(event);
  });

  // The host says whether the core is reachable. After a reconnect the board refetches what it shows.
  client.onConnection((connected) => {
    const wasConnected = store.getState().connected;
    store.getState().setConnected(connected);
    if (connected && !wasConnected) {
      void store.getState().fetchTasks();
      void store.getState().fetchAgents();
      const active = store.getState().activeTaskId;
      if (active) void store.getState().selectTask(active);
    }
  });

  return store;
}

/** Runs a board action and shows its failure as a notice, instead of leaving an unhandled rejection. */
export function noticeOnFailure(store: OrchestraStoreInstance, action: Promise<unknown>): void {
  action.catch((err: unknown) => {
    store.getState().pushNotice('action_failed', err instanceof Error ? err.message : String(err));
  });
}
