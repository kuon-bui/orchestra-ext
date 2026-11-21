import { createStore } from 'zustand/vanilla';
import type {
  AgentEvent,
  AgentInfo,
  CoreEvent,
  DiffEntry,
  ModelPins,
  PlanForecast,
  PlanV1,
  ReviewDecision,
  RunBrief,
  RunKind,
  RunState,
  SubtaskState,
  TaskBudget,
  TaskMode,
  TaskProgress,
  TaskRecord,
  TaskState,
  UiView,
} from '@orchestra/protocol';
// Not the package barrel: it compiles Ajv validators, which the webview CSP (no 'unsafe-eval') rejects.
import { lastActivityOf, stepOf } from '@orchestra/protocol/progress';
import type { HostBridge } from '../bridge/types.ts';
import type { WebUiRpcClient } from '../bridge/rpc-client.ts';
import type {
  BudgetMetric,
  ContinueOptions,
  ContinueResult,
  OrchestraState,
  PauseInfo,
  PendingPermission,
  ScreenType,
  TaskDetailView,
} from './types.ts';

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

/** How long the core waits for an answer by default (permission broker `askTimeoutSec`, 120 s). */
const PERMISSION_PROMPT_MS = 120_000;

/** The prompt of a `permission.requested` payload; it expires `PERMISSION_PROMPT_MS` after `askedAt`. */
function pendingPermissionOf(payload: Record<string, unknown>, askedAt: number): PendingPermission {
  const options = Array.isArray(payload['options']) ? (payload['options'] as PendingPermission['options']) : [];
  return {
    requestId: String(payload['requestId'] ?? payload['id'] ?? ''),
    tool: String(payload['tool'] ?? ''),
    ...permissionTarget(payload),
    options,
    expiresAt: askedAt + PERMISSION_PROMPT_MS,
  };
}

/** JSON-RPC `Method not found`: a core without the method. */
const METHOD_NOT_FOUND = -32601;

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * What the user has to decide before `task.continue` can go on, read from its error (the core names it in the
 * message and puts the details in `data`). Undefined for any other error, or for details that are malformed.
 */
function continueNeed(err: unknown): Exclude<ContinueResult, { ok: true }> | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { message, data } = err as { message?: unknown; data?: unknown };
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (message === 'confirm_main_repo') {
    const files = d['changedFiles'];
    return {
      ok: false,
      need: 'confirm_main_repo',
      changedFiles: isStrings(files) ? files : [],
      ...(d['changedFilesUnknown'] === true ? { changedFilesUnknown: true as const } : {}),
    };
  }
  if (message === 'budget_exceeded') {
    const metric = asBudgetMetric(d['metric']);
    const current = finite(d['current']);
    const limit = finite(d['limit']);
    if (metric === undefined || current === undefined || limit === undefined) return undefined;
    return { ok: false, need: 'budget', metric, current, limit };
  }
  if (message === 'missing_branches' && isStrings(d['branches'])) {
    return { ok: false, need: 'missing_branches', branches: d['branches'] };
  }
  return undefined;
}

/** `a` and `b` in seq order, one event per seq (the one in `a` wins). */
function mergeEvents(a: CoreEvent[], b: CoreEvent[]): CoreEvent[] {
  const seen = new Set(a.map((e) => e.seq));
  const extra = b.filter((e) => !seen.has(e.seq) && seen.add(e.seq));
  return extra.length === 0 ? a : [...a, ...extra].sort((x, y) => x.seq - y.seq);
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
  /**
   * Core events that arrived while the pause-info replay was in flight. The core sends the replayed events before its
   * answer, and the answer's `lastSeq` says which of them are history (at or below it) and which are live (P2.19 R1).
   */
  let replayBuffer: CoreEvent[] | undefined;
  /** Key of the latest task prefill; never reused, so each prefill remounts the create form. */
  let prefillSeq = 0;
  /** Seqs a replay found live although they are at or below its baseline (see requestPauseReplay). */
  const forcedLive = new Set<number>();
  /** Counts openTask calls, so the pages of an older call never land in the detail of a newer one. */
  let openCount = 0;
  /**
   * Counts screen changes (the user's and the host's, all through `goTo`), so a late task.get never pulls the view
   * back to the task screen from where it went.
   */
  let navCount = 0;
  /** State each paused task was paused from: the step a task shows when it fails or is cancelled while paused. */
  const pausedFromOf = new Map<string, TaskState>();

  /** Paused tasks still without pause info after the replay (or after giving up) resume without a budget. */
  const settleUnknownPauses = () => {
    store.setState((s) => {
      const missing = s.tasks.filter((t) => t.state === 'paused' && !s.pauses[t.id]);
      if (missing.length === 0) return {};
      return { pauses: { ...s.pauses, ...Object.fromEntries(missing.map((t) => [t.id, {}])) } };
    });
  };

  /**
   * Asks the core for the events since 0; marked done only once that call succeeded, retried up to 3 times. The events
   * that arrive meanwhile are held, then the history among them only rebuilds pause info: no notice, modal or reveal.
   */
  const requestPauseReplay = (attempt: number): void => {
    pauseReplayRunning = true;
    replayBuffer = [];
    client
      .call('events.subscribe', { sinceSeq: 0 })
      .then(async (res) => {
        // The core sent the replayed events before this answer, so they are all in the buffer by now.
        const all = takeReplayBuffer();
        // An event committed after the request left and before the core handled it comes twice: pushed live first,
        // then replayed. It is at or below lastSeq, but it is live.
        const twice = new Set<number>();
        const held: CoreEvent[] = [];
        for (const e of all) {
          if (held.length > 0 && held[held.length - 1]!.seq === e.seq) twice.add(e.seq);
          else held.push(e);
        }
        // An older core does not send lastSeq: everything it sent before answering is then taken for history.
        const baseline =
          typeof res?.lastSeq === 'number' ? res.lastSeq : held.reduce((max, e) => Math.max(max, e.seq), 0);
        const isHistory = (e: CoreEvent) => e.seq <= baseline && !twice.has(e.seq);
        markReplayBaseline(baseline);
        // In seq order, so the last word on a task's pause comes last.
        for (const e of held) {
          if (isHistory(e)) applyReplayedHistory(e);
          else await applyLive(e);
        }
        pauseReplayRequested = true;
        pauseReplayRunning = false;
        settleUnknownPauses();
      })
      .catch(async () => {
        // Nothing tells history from live here, so what arrived is applied as usual (a lost notice is worse).
        for (const e of takeReplayBuffer()) await store.getState().handleEvent(e);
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
    coreCrash: null,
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
    detail: null,
    taskPrefill: null,
    loading: false,
    error: null,

    setConnected: (connected) => set({ connected }),
    retryConnection: async () => {
      if (!get().coreCrash) {
        await get().fetchTasks();
        return;
      }
      // The host restarts the core; once it reports the connection, the board refetches (see onConnection).
      try {
        await bridge.callIde('ide.retryCore', {});
      } catch (err) {
        get().pushNotice('action_failed', err instanceof Error ? err.message : String(err));
      }
    },
    setLanguage: (lang) => set({ language: lang }),
    setTheme: (theme) => set({ theme }),
    navigate: (screen) => goTo(screen, { taskPrefill: null }),
    prefillTask: (description) => goTo('create', { taskPrefill: { description, key: ++prefillSeq } }),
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
        // The replay is asked once: a task paused later whose pause event this board missed resumes without a budget.
        if (unexplained && pauseReplayRequested) settleUnknownPauses();
        else if (unexplained && !pauseReplayRunning) requestPauseReplay(0);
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
        // A newer selection (another card, a host reveal) made meanwhile keeps its task.
        if (get().activeTaskId !== taskId) return;
        set({ activeTask: detail, diffs, loading: false });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err), loading: false });
      }
    },

    openTask: async (taskId: string) => {
      const mine = ++openCount;
      const navAtClick = navCount;
      const current = () => openCount === mine && get().detail?.taskId === taskId;
      set({ detail: { taskId, events: [], loading: true, legacy: false } });
      await get().selectTask(taskId);
      if (!current()) return;
      if (navCount !== navAtClick) {
        // The user went elsewhere while task.get was under way: stay there and drop what this call began.
        set({ detail: null });
        return;
      }
      goTo('task', { taskPrefill: null });
      const update = (patch: Partial<TaskDetailView>) =>
        set((s) => (s.detail && current() ? { detail: { ...s.detail, ...patch } } : {}));
      const fallBack = () => update({ events: [], loading: false, legacy: true });
      let afterSeq: number | undefined;
      try {
        for (;;) {
          const res = await client.call('task.events', afterSeq === undefined ? { taskId } : { taskId, afterSeq });
          if (!current()) return;
          // An older core answers null for a method it has no handler for.
          if (!res || !Array.isArray(res.events)) return fallBack();
          const page = res.events;
          set((s) =>
            s.detail && current() ? { detail: { ...s.detail, events: mergeEvents(s.detail.events, page) } } : {},
          );
          const next = res.nextSeq;
          if (typeof next !== 'number' || next <= (afterSeq ?? -1)) break;
          afterSeq = next;
        }
        update({ loading: false });
      } catch (err) {
        if (!current()) return;
        if ((err as { code?: unknown } | null)?.code === METHOD_NOT_FOUND) return fallBack();
        update({ loading: false });
        set({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    continueTask: async (taskId: string, options?: ContinueOptions): Promise<ContinueResult> => {
      try {
        await client.call('task.continue', { taskId, ...options });
      } catch (err) {
        const need = continueNeed(err);
        if (need) return need;
        get().pushNotice('action_failed', err instanceof Error ? err.message : String(err));
        throw err;
      }
      if (get().activeTaskId === taskId) await get().selectTask(taskId);
      return { ok: true };
    },

    createTask: async (input: {
      title: string;
      description: string;
      mode: TaskMode;
      scope?: string[];
      plannerAgent?: string;
      models?: ModelPins;
    }) => {
      set({ loading: true, error: null });
      try {
        const res = await client.call('task.create', {
          title: input.title,
          description: input.description,
          mode: input.mode,
          scope: input.scope,
          plannerAgent: input.plannerAgent,
          models: input.models,
        });
        await get().fetchTasks();
        if (input.mode === 'step') {
          await get().selectTask(res.taskId);
          goTo('plan');
        } else {
          await showTask(res.taskId);
        }
        set({ loading: false });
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
        await showTask(taskId);
        set({ loading: false });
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
        goTo('board', { loading: false });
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

    showPermission: (requestId: string) => {
      const asked = get().detail?.events.find(
        (e) =>
          e.type === 'permission.requested' &&
          (e.payload as { requestId?: unknown } | null)?.requestId === requestId,
      );
      // Counted from now, as a live prompt is: the core still waits (an expired request is resolved in the log), and a
      // countdown already at zero would deny it at once.
      if (!asked) return;
      set({ pendingPermissionRequest: pendingPermissionOf(asked.payload as Record<string, unknown>, Date.now()) });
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

    fetchForecast: async (taskId: string, version: number): Promise<PlanForecast[]> => {
      try {
        const rows = await client.call('plan.forecast', { taskId, version });
        // An older core answers null for a method it has no handler for.
        return Array.isArray(rows) ? rows : [];
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== METHOD_NOT_FOUND) {
          set({ error: err instanceof Error ? err.message : String(err) });
        }
        return [];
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
      // During the pause-info replay, events wait until its answer says which are history.
      if (tracked && replayBuffer) {
        replayBuffer.push(event);
        return;
      }
      let history = false;
      if (tracked) {
        if (applied.has(event.seq)) return;
        applied.add(event.seq);
        if (state.lastSeq === 0) {
          // The first event: the board starts from here. Its history is fetched (task.list), not replayed.
          firstSeq = event.seq;
        } else if (firstSeq !== undefined && event.seq < firstSeq && !forcedLive.has(event.seq)) {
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

      if (tracked) appendDetailEvent(event);
      if (history) {
        applyHistory(event);
        return;
      }
      applyProgress(event);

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
          // A fix round starts: the task screen needs the new round (and the review that asked for it).
          if (payload.to === 'changes_requested' && taskId) refreshDetail(taskId);
          break;
        }

        case 'review.completed': {
          // The event carries only the decision and an issue count; the review itself comes with task.get.
          if (event.taskId) refreshDetail(event.taskId);
          break;
        }

        case 'permission.requested': {
          const payload = (event.payload ?? {}) as Record<string, unknown>;
          set({ pendingPermissionRequest: pendingPermissionOf(payload, Date.now()) });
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

        case 'agent.health_changed': {
          // The Agents screen follows health live, including the Claude Code download progress in `detail`.
          const payload = event.payload as { agentId?: string; health?: AgentInfo['health'] } | undefined;
          const agentId = payload?.agentId;
          const health = payload?.health;
          if (agentId && health) {
            set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, health } : a)) }));
          }
          break;
        }

        case 'ui.reveal_requested': {
          const payload = event.payload as { taskId: string; view: UiView };
          const screenMap: Record<UiView, ScreenType> = {
            board: 'board',
            plan: 'plan',
            timeline: 'task',
            diff: 'result',
          };
          const screen = screenMap[payload.view] ?? 'board';
          if (screen === 'task') {
            await showTask(payload.taskId);
          } else {
            await get().selectTask(payload.taskId);
            goTo(screen);
          }
          break;
        }

        default:
          break;
      }
    },
  }));

  /** Every screen change goes through here (see `navCount`). */
  function goTo(screen: ScreenType, patch: Partial<OrchestraState> = {}): void {
    navCount++;
    store.setState({ ...patch, currentScreen: screen });
  }

  /**
   * Opens the task screen with the log of the task: every way onto that screen goes through `openTask`. A failure is
   * already in `error`, and the screen then shows what `task.get` gave.
   */
  async function showTask(taskId: string): Promise<void> {
    await store
      .getState()
      .openTask(taskId)
      .catch(() => {});
  }

  /** A task.get of the task on the task screen is under way, and whether another one was asked for meanwhile. */
  let refreshing = false;
  let refreshAgain = false;

  /**
   * Fetches the task on the task screen again (task.get), for what its events do not carry: the review body and the
   * subtask's review round. Nothing for another task or off that screen; asks made while one runs are folded into one
   * more fetch after it. selectTask publishes no event, so this cannot feed itself.
   */
  function refreshDetail(taskId: string): void {
    if (store.getState().detail?.taskId !== taskId) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    void store
      .getState()
      .selectTask(taskId)
      .finally(() => {
        refreshing = false;
        if (!refreshAgain) return;
        refreshAgain = false;
        refreshDetail(taskId);
      });
  }

  function takeReplayBuffer(): CoreEvent[] {
    const held = replayBuffer ?? [];
    replayBuffer = undefined;
    return [...held].sort((a, b) => a.seq - b.seq);
  }

  /** After a replay up to `baseline` (the core's last seq when it answered), events older than it are history. */
  function markReplayBaseline(baseline: number): void {
    if (firstSeq === undefined && baseline > 0) firstSeq = baseline + 1;
    if (baseline > store.getState().lastSeq) store.setState({ lastSeq: baseline });
  }

  /** A replayed event at or below the baseline: counted as seen, and it may only rebuild pause info. */
  function applyReplayedHistory(e: CoreEvent): void {
    if (applied.has(e.seq)) return;
    applied.add(e.seq);
    appendDetailEvent(e);
    applyHistory(e);
  }

  /** A held event that is live, even if its seq is at or below the baseline. */
  async function applyLive(e: CoreEvent): Promise<void> {
    forcedLive.add(e.seq);
    try {
      await store.getState().handleEvent(e);
    } finally {
      forcedLive.delete(e.seq);
    }
  }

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

  /** An event of the task on the task screen joins its events, once per seq and in seq order. */
  function appendDetailEvent(event: CoreEvent): void {
    const detail = store.getState().detail;
    if (!detail || event.taskId !== detail.taskId) return;
    const last = detail.events[detail.events.length - 1];
    const events = !last || last.seq < event.seq ? [...detail.events, event] : mergeEvents(detail.events, [event]);
    if (events !== detail.events) store.setState({ detail: { ...detail, events } });
  }

  function patchProgress(taskId: string, patch: (t: TaskRecord, p: TaskProgress) => TaskRecord): void {
    store.setState((s) => {
      if (!s.tasks.some((t) => t.id === taskId && t.progress)) return {};
      return { tasks: s.tasks.map((t) => (t.id === taskId && t.progress ? patch(t, t.progress) : t)) };
    });
  }

  /**
   * Keeps the progress summary of a board card current from the live events, the way the core computes it
   * (task-progress.ts). A card without progress (an older core) is left as it is.
   */
  function applyProgress(event: CoreEvent): void {
    const taskId = event.taskId;
    if (!taskId) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    switch (event.type) {
      case 'task.state_changed': {
        const to = text(payload['to']) as TaskState | undefined;
        const from = text(payload['from']) as TaskState | undefined;
        if (!to) return;
        if (to === 'paused') {
          const pausedFrom = (text(payload['pausedFrom']) as TaskState | undefined) ?? from;
          if (pausedFrom) pausedFromOf.set(taskId, pausedFrom);
        }
        // Where a task that fails or is cancelled came from: its own state, or the state it was paused from.
        const origin = from === 'paused' ? pausedFromOf.get(taskId) : from;
        const pausedFrom = pausedFromOf.get(taskId);
        if (to !== 'paused') pausedFromOf.delete(taskId);
        // A task that was already paused when the board connected fails from a state this board never saw: the
        // core knows (`failedFrom`), so ask again and let the card heal (Continue needs it).
        if (to === 'failed' && !origin) void store.getState().fetchTasks();
        const reason = text(payload['reason']);
        patchProgress(taskId, (t, p) => {
          const next: TaskRecord = { ...t };
          delete next.failedFrom;
          delete next.failedReason;
          // Without a known origin a failed or cancelled card keeps the step it had.
          const step =
            to === 'paused'
              ? stepOf(to, pausedFrom)
              : to === 'failed'
                ? origin
                  ? stepOf(to, undefined, origin)
                  : p.step
                : to === 'cancelled'
                  ? origin
                    ? stepOf(origin)
                    : p.step
                  : stepOf(to);
          return {
            ...next,
            ...(to === 'failed' && origin ? { failedFrom: origin, ...(reason ? { failedReason: reason } : {}) } : {}),
            progress: { ...p, step },
          };
        });
        return;
      }
      case 'subtask.state_changed': {
        const subtaskId = text(payload['subtaskId']);
        const to = text(payload['to']) as SubtaskState | undefined;
        const key = text(payload['key']);
        if (!subtaskId || !to) return;
        patchProgress(taskId, (t, p) => {
          const known = p.subtasks.some((s) => s.subtaskId === subtaskId);
          const subtasks = known
            ? p.subtasks.map((s) => (s.subtaskId === subtaskId ? { ...s, state: to } : s))
            : key
              ? [...p.subtasks, { subtaskId, key, state: to }]
              : p.subtasks;
          return { ...t, progress: { ...p, subtasks } };
        });
        return;
      }
      case 'run.started': {
        const kind = text(payload['kind']) as RunKind | undefined;
        const agentId = text(payload['agentId']);
        if (!event.runId || !kind || !agentId) return;
        const run: RunBrief = { runId: event.runId, kind, agentId, state: 'running' };
        const subtaskId = text(payload['subtaskId']);
        patchProgress(taskId, (t, p) => {
          // A new run has done nothing yet: the last activity shown belongs to the run before it.
          if (subtaskId) {
            const subtasks = p.subtasks.map((s) => {
              if (s.subtaskId !== subtaskId) return s;
              const started = { ...s, run };
              delete started.last;
              return started;
            });
            return { ...t, progress: { ...p, subtasks } };
          }
          if (kind !== 'plan' && kind !== 'integrate_fix') return t;
          const started = { ...p, taskRun: run };
          delete started.taskLast;
          return { ...t, progress: started };
        });
        return;
      }
      case 'run.output': {
        const runId = event.runId;
        const last = runId ? lastActivityOf(payload as unknown as AgentEvent, event.ts) : undefined;
        if (!runId || !last) return;
        patchProgress(taskId, (t, p) => {
          if (p.taskRun?.runId === runId) return { ...t, progress: { ...p, taskLast: last } };
          if (!p.subtasks.some((s) => s.run?.runId === runId)) return t;
          return {
            ...t,
            progress: { ...p, subtasks: p.subtasks.map((s) => (s.run?.runId === runId ? { ...s, last } : s)) },
          };
        });
        return;
      }
      case 'run.ended': {
        const runId = event.runId;
        const state = text(payload['state']) as RunState | undefined;
        if (!runId || !state) return;
        patchProgress(taskId, (t, p) => {
          if (p.taskRun?.runId === runId) return { ...t, progress: { ...p, taskRun: { ...p.taskRun, state } } };
          if (!p.subtasks.some((s) => s.run?.runId === runId)) return t;
          const subtasks = p.subtasks.map((s) => (s.run?.runId === runId ? { ...s, run: { ...s.run, state } } : s));
          return { ...t, progress: { ...p, subtasks } };
        });
        return;
      }
      default:
        return;
    }
  }

  // The task screen's events are dropped as soon as the screen is left, whoever navigated away.
  store.subscribe((state, previous) => {
    if (previous.currentScreen === 'task' && state.currentScreen !== 'task' && state.detail) {
      store.setState({ detail: null });
    }
  });

  // Auto attach to event listener on client
  client.onEvent((event) => {
    void store.getState().handleEvent(event);
  });

  // Host notifications that are not core traffic (both IDE hosts send these).
  bridge.onMessage((data: unknown) => {
    const msg = data as { method?: unknown; params?: { description?: unknown } } | null;
    if (msg?.method === 'host.prefillTask' && typeof msg.params?.description === 'string') {
      store.getState().prefillTask(msg.params.description);
    }
  });

  // The host says whether the core is reachable. After a reconnect the board refetches what it shows.
  client.onConnection((connected, info) => {
    const wasConnected = store.getState().connected;
    store.getState().setConnected(connected);
    store.setState({ coreCrash: info?.crashed ? { error: info.error ?? '' } : null });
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
