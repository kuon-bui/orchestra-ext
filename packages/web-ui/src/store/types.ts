import type {
  AgentInfo,
  CoreEvent,
  DiffEntry,
  ModelPins,
  PlanForecast,
  PlanV1,
  ReviewDecision,
  RunKind,
  TaskDetail,
  TaskBudget,
  TaskMode,
  TaskRecord,
} from '@orchestra/protocol';

export type ScreenType = 'board' | 'create' | 'plan' | 'task' | 'permission' | 'result' | 'agents';

/** What the task screen shows: the events of one task, and whether the core could not list them (an older core). */
export type TaskDetailView = {
  taskId: string;
  events: CoreEvent[];
  loading: boolean;
  /** The core has no `task.events`: the screen falls back to `activeTask.runs`. */
  legacy: boolean;
};

export type ContinueOptions = {
  plannerAgent?: string;
  models?: ModelPins;
  /** Run kinds whose stored pins the core removes (an older core ignores this). */
  clearModels?: RunKind[];
  budget?: TaskBudget;
  confirmMainRepo?: boolean;
};

/** How `task.continue` ended: done, or what the user has to decide first. */
export type ContinueResult =
  | { ok: true }
  | { ok: false; need: 'confirm_main_repo'; changedFiles: string[]; changedFilesUnknown?: true }
  | { ok: false; need: 'budget'; metric: BudgetMetric; current: number; limit: number }
  | { ok: false; need: 'missing_branches'; branches: string[] };

export type PendingPermission = {
  requestId: string;
  tool: string;
  command?: string;
  path?: string;
  options: Array<{
    optionId: string;
    name: string;
    kind: string;
    duration: string;
  }>;
  expiresAt?: number;
};

/** The budget metrics the core pauses a task on (budget-tracker.ts). */
export type BudgetMetric = 'usd' | 'tokens' | 'duration';

/**
 * Why a task is paused, from the latest `task.state_changed` to `paused` (and the `budget.exceeded` before it).
 * `metric`, `current` and `limit` are set only for a budget pause.
 */
export type PauseInfo = {
  reason?: string;
  metric?: BudgetMetric;
  current?: number;
  limit?: number;
};

export type NoticeKind = 'budget_warning' | 'budget_exceeded' | 'permission_rejected' | 'action_failed';

export type Notice = {
  kind: NoticeKind;
  text: string;
  at: number;
  /** The event's seq (one notice per event); negative for a notice the board raised itself. */
  seq: number;
};

export type OrchestraState = {
  connected: boolean;
  /** Set while the host has stopped restarting a core that keeps crashing; `error` is its last error. */
  coreCrash: { error: string } | null;
  tasks: TaskRecord[];
  activeTaskId: string | null;
  activeTask: TaskDetail | null;
  diffs: DiffEntry[];
  agents: AgentInfo[];
  pendingPermissionRequest: PendingPermission | null;
  notices: Notice[];
  /**
   * Pause info of each paused task, by task id; dropped when the task leaves `paused`. Missing for a paused task
   * means not known yet (the board is asking the core to replay history); `{}` means known to be unknown.
   */
  pauses: Record<string, PauseInfo>;
  lastSeq: number;
  language: 'en' | 'vi';
  theme: 'light' | 'dark';
  currentScreen: ScreenType;
  /** Events of the task on the task screen; null on every other screen. */
  detail: TaskDetailView | null;
  /**
   * Description the host asked to put in the create form (`host.prefillTask`, e.g. New Task from Selection). `key`
   * changes on every prefill so the form starts over; navigating anywhere clears it.
   */
  taskPrefill: { description: string; key: number } | null;
  loading: boolean;
  error: string | null;

  // Actions
  setConnected: (connected: boolean) => void;
  /** The banner's Retry: restarts a core that keeps crashing (through the host), otherwise refetches the tasks. */
  retryConnection: () => Promise<void>;
  setLanguage: (lang: 'en' | 'vi') => void;
  setTheme: (theme: 'light' | 'dark') => void;
  navigate: (screen: ScreenType) => void;
  /** Opens the create screen with `description` filled in and an empty title. */
  prefillTask: (description: string) => void;
  dismissNotice: (seq: number) => void;
  pushNotice: (kind: NoticeKind, text: string) => void;
  fetchTasks: () => Promise<void>;
  selectTask: (taskId: string) => Promise<void>;
  /** Selects the task, opens the task screen and loads its events (`task.events`, page by page). */
  openTask: (taskId: string) => Promise<void>;
  /** Continues a failed task. What the user must decide first comes back as `{ ok: false, need }`. */
  continueTask: (taskId: string, options?: ContinueOptions) => Promise<ContinueResult>;
  createTask: (input: {
    title: string;
    description: string;
    mode: TaskMode;
    scope?: string[];
    plannerAgent?: string;
    models?: ModelPins;
  }) => Promise<string>;
  updatePlan: (taskId: string, baseVersion: number, body: PlanV1) => Promise<number>;
  approvePlan: (taskId: string, version: number) => Promise<void>;
  /** The models the core expects for each subtask of a plan version; empty on a core without `plan.forecast`. */
  fetchForecast: (taskId: string, version: number) => Promise<PlanForecast[]>;
  decideReview: (taskId: string, decision: ReviewDecision, feedback?: string) => Promise<void>;
  /** `budget` is sent only with `resume` (a raised limit after a budget pause). */
  controlTask: (taskId: string, action: 'pause' | 'resume' | 'cancel', budget?: TaskBudget) => Promise<void>;
  retrySubtask: (subtaskId: string) => Promise<string>;
  skipSubtask: (subtaskId: string, reason?: string) => Promise<void>;
  reassignSubtask: (subtaskId: string, agentId: string) => Promise<void>;
  cancelRun: (runId: string) => Promise<void>;
  /**
   * Puts up the prompt of a permission request in the open task's log: one asked before this board saw it live (the
   * task screen was opened later) has no prompt otherwise. Does nothing for a request the log does not have.
   */
  showPermission: (requestId: string) => void;
  respondPermission: (requestId: string, optionId: string) => Promise<void>;
  fetchAgents: () => Promise<void>;
  checkAgents: () => Promise<void>;
  openFile: (path: string, line?: number) => Promise<void>;
  openDiff: (path: string, leftRef: string, rightRef: string, title?: string) => Promise<void>;
  handleEvent: (event: CoreEvent) => Promise<void>;
};
