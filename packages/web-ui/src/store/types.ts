import type {
  AgentInfo,
  CoreEvent,
  DiffEntry,
  PlanV1,
  ReviewDecision,
  TaskDetail,
  TaskMode,
  TaskRecord,
} from '@orchestra/protocol';

export type ScreenType = 'board' | 'create' | 'plan' | 'activity' | 'permission' | 'result' | 'agents';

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

export type Notice = {
  kind: 'budget_warning' | 'budget_exceeded' | 'permission_rejected';
  text: string;
  at: number;
};

export type OrchestraState = {
  connected: boolean;
  tasks: TaskRecord[];
  activeTaskId: string | null;
  activeTask: TaskDetail | null;
  diffs: DiffEntry[];
  agents: AgentInfo[];
  pendingPermissionRequest: PendingPermission | null;
  notices: Notice[];
  lastSeq: number;
  language: 'en' | 'vi';
  theme: 'light' | 'dark';
  currentScreen: ScreenType;
  loading: boolean;
  error: string | null;

  // Actions
  setConnected: (connected: boolean) => void;
  setLanguage: (lang: 'en' | 'vi') => void;
  setTheme: (theme: 'light' | 'dark') => void;
  navigate: (screen: ScreenType) => void;
  dismissNotice: (at: number) => void;
  fetchTasks: () => Promise<void>;
  selectTask: (taskId: string) => Promise<void>;
  createTask: (input: {
    title: string;
    description: string;
    mode: TaskMode;
    scope?: string[];
    plannerAgent?: string;
  }) => Promise<string>;
  updatePlan: (taskId: string, baseVersion: number, body: PlanV1) => Promise<number>;
  approvePlan: (taskId: string, version: number) => Promise<void>;
  decideReview: (taskId: string, decision: ReviewDecision, feedback?: string) => Promise<void>;
  controlTask: (taskId: string, action: 'pause' | 'resume' | 'cancel') => Promise<void>;
  retrySubtask: (subtaskId: string) => Promise<string>;
  skipSubtask: (subtaskId: string, reason?: string) => Promise<void>;
  reassignSubtask: (subtaskId: string, agentId: string) => Promise<void>;
  cancelRun: (runId: string) => Promise<void>;
  respondPermission: (requestId: string, optionId: string) => Promise<void>;
  fetchAgents: () => Promise<void>;
  checkAgents: () => Promise<void>;
  openFile: (path: string, line?: number) => Promise<void>;
  openDiff: (path: string, leftRef: string, rightRef: string, title?: string) => Promise<void>;
  handleEvent: (event: CoreEvent) => Promise<void>;
};
