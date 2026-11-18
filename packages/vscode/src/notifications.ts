import type * as vscode from 'vscode';
import type { CoreEvent, TaskDetail, UiView } from '@orchestra/protocol';
import type { CoreManager } from './core-manager.ts';

export type NotificationControllerOptions = {
  coreManager: CoreManager;
  vscode?: typeof vscode;
  /** True when the board webview is on screen. */
  isBoardVisible: () => boolean;
  /** Brings the board forward on a task and view. */
  revealBoard: (payload: { taskId: string; view?: UiView }) => Promise<void> | void;
  /** Clock for the start time (events older than it are history, never notified). Default `Date.now`. */
  now?: () => number;
};

type PermissionOption = { optionId: string; name: string; kind: string };

const OPEN_BOARD = 'Open Board';
const APPROVE_PLAN = 'Approve Plan';
/** The core turns allow_always into allow once, so it is not offered. */
const OFFERED_KINDS = new Set(['allow_once', 'reject_once', 'reject']);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Longest agent-controlled string shown in a notification. */
const MAX_SHOWN = 200;

/**
 * Agent-controlled text (task title, subtask key, tool, command, path) for a notification: markdown link syntax is
 * neutralised (`[`/`]` become `(`/`)`, so no link can be rendered) and the text is capped at 200 characters.
 */
export function shown(text: string): string {
  const safe = text.replace(/\[/g, '(').replace(/\]/g, ')');
  return safe.length > MAX_SHOWN ? `${safe.slice(0, MAX_SHOWN - 1)}…` : safe;
}

/** A command as the core reads it: `command` (or `rawInput.command`), a string or an argv array, plus `args`. */
function commandOf(detail: Record<string, unknown>): string | undefined {
  const raw = asRecord(detail['rawInput']);
  const command = detail['command'] ?? raw['command'];
  const argsValue = Array.isArray(detail['args']) ? detail['args'] : Array.isArray(raw['args']) ? raw['args'] : [];
  const args = argsValue.map(String);
  if (typeof command === 'string' && command.length > 0) return [command, ...args].join(' ');
  if (Array.isArray(command) && command.length > 0) return [...command.map(String), ...args].join(' ');
  return undefined;
}

/** The path of a file tool call: `path`, or the first of the ACP `locations`. */
function pathOf(detail: Record<string, unknown>): string | undefined {
  const locations = Array.isArray(detail['locations']) ? detail['locations'] : [];
  return nonEmpty(detail['path']) ?? nonEmpty(asRecord(locations[0])['path']);
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** An amount in the budget metric's own unit, as on the board: `$5.88`, `12000 tokens`, `620 s`. */
function budgetAmount(metric: string, n: number): string {
  if (metric === 'usd') {
    // Cents as usual; a sub-cent amount keeps its digits ($0.015, not a misleading $0.01).
    const cents = n * 100;
    return Math.abs(cents - Math.round(cents)) < 1e-9 ? `$${n.toFixed(2)}` : `$${String(Number(n.toFixed(6)))}`;
  }
  return metric === 'tokens' ? `${n} tokens` : `${n} s`;
}

/**
 * `$5.88 of $5.00` for a budget pause (`task.state_changed` to `paused` with `metric`/`current`/`limit`, reason
 * `budget_exceeded: <metric>`); undefined for any other pause.
 */
function budgetPauseText(payload: Record<string, unknown>): string | undefined {
  const reason = nonEmpty(payload['reason']);
  const metric = nonEmpty(payload['metric']) ?? reason?.match(/^budget_exceeded:\s*(\w+)/)?.[1];
  if (!metric) return undefined;
  const current = finite(payload['current']);
  const limit = finite(payload['limit']);
  if (current === undefined || limit === undefined) return `${metric} limit reached`;
  return `${budgetAmount(metric, current)} of ${budgetAmount(metric, limit)}`;
}

/**
 * Shows native IDE notifications when Orchestra needs the user: a permission request, a plan to approve, a
 * task to review, a failed or blocked subtask, a task paused on its budget. Permissions and plans can be answered
 * from the notification. Every decision goes through the CoreManager connection, so the core records it as coming
 * from the IDE.
 */
export class NotificationController {
  private readonly vsc: typeof vscode;
  private readonly coreManager: CoreManager;
  private readonly isBoardVisible: () => boolean;
  private readonly revealBoard: NotificationControllerOptions['revealBoard'];
  private readonly unsub: () => void;
  private readonly titles = new Map<string, string>();
  private readonly notifiedRequests = new Set<string>();
  private readonly resolvedRequests = new Set<string>();
  /** Keys of `<id>:<state>` that are currently notified; cleared when the item leaves that state. */
  private readonly activeStates = new Set<string>();
  /** Events from before the controller started are history (a replay), not something the user must act on now. */
  private readonly startedAt: number;
  /** Highest event seq handled; a seq at or below it is a replay of an event already seen. */
  private maxSeq = 0;
  private disposed = false;

  constructor(options: NotificationControllerOptions) {
    this.vsc = options.vscode ?? (globalThis as unknown as { vscode: typeof vscode }).vscode;
    this.coreManager = options.coreManager;
    this.isBoardVisible = options.isBoardVisible;
    this.revealBoard = options.revealBoard;
    this.startedAt = (options.now ?? Date.now)();
    this.unsub = options.coreManager.onEvent((event) => {
      // Replays (a board asking for history over the shared connection, a seq gap) must not toast old requests.
      if (typeof event.seq === 'number' && event.seq > 0) {
        if (event.seq <= this.maxSeq) return;
        this.maxSeq = event.seq;
      }
      if (typeof event.ts === 'number' && event.ts < this.startedAt) return;
      // Never let a notification problem reach the event dispatcher.
      void Promise.resolve()
        .then(() => this.handle(event))
        .catch(() => {});
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unsub();
  }

  private async handle(event: CoreEvent): Promise<void> {
    switch (event.type) {
      case 'permission.resolved': {
        const requestId = nonEmpty(asRecord(event.payload)['requestId']);
        if (requestId) this.resolvedRequests.add(requestId);
        return;
      }
      case 'permission.requested':
        return this.onPermissionRequested(event);
      case 'task.state_changed':
        return this.onTaskState(event);
      case 'subtask.state_changed':
        return this.onSubtaskState(event);
      default:
        return;
    }
  }

  /** Off by setting, or the user is already looking at the board (its own modal or screen is in front). */
  private shouldShow(): boolean {
    const enabled = this.vsc.workspace.getConfiguration?.('orchestra')?.get<boolean>('notifications', true);
    if (enabled === false) return false;
    const focused = this.vsc.window.state?.focused === true;
    return !(focused && this.isBoardVisible());
  }

  /** True the first time an id/state pair is seen; it re-arms once the item leaves that state. */
  private enterState(id: string, from: unknown, to: string): boolean {
    if (typeof from === 'string') this.activeStates.delete(`${id}:${from}`);
    const key = `${id}:${to}`;
    if (this.activeStates.has(key)) return false;
    this.activeStates.add(key);
    return true;
  }

  private async onPermissionRequested(event: CoreEvent): Promise<void> {
    const payload = asRecord(event.payload);
    const requestId = nonEmpty(payload['requestId']);
    const taskId = event.taskId;
    if (!requestId || !taskId) return;
    if (this.notifiedRequests.has(requestId)) return;
    this.notifiedRequests.add(requestId);
    if (!this.shouldShow()) return;

    const tool = shown(nonEmpty(payload['tool']) ?? 'A tool');
    const detail = asRecord(payload['detail']);
    // Never just the tool title when the agent said what it runs or touches: the user must not approve blind.
    const command = commandOf(detail);
    const target = command !== undefined ? shown(command) : shown(pathOf(detail) ?? tool);
    const options = (Array.isArray(payload['options']) ? payload['options'] : [])
      .map((o) => asRecord(o) as unknown as PermissionOption)
      .filter((o) => OFFERED_KINDS.has(o.kind) && nonEmpty(o.name) && nonEmpty(o.optionId));
    const byLabel = new Map<string, string>();
    for (const o of options) if (!byLabel.has(o.name)) byLabel.set(o.name, o.optionId);

    const choice = await this.vsc.window.showWarningMessage(
      `Orchestra: ${tool} wants to run \`${target}\``,
      ...byLabel.keys(),
      OPEN_BOARD,
    );
    if (this.disposed || !choice) return;
    if (choice === OPEN_BOARD) return this.open(taskId, 'board');

    const optionId = byLabel.get(choice);
    if (!optionId) return;
    if (this.resolvedRequests.has(requestId)) {
      await this.vsc.window.showInformationMessage('Orchestra: this request was already answered');
      return;
    }
    try {
      await this.coreManager.call('permission.respond', { requestId, optionId });
    } catch (err) {
      await this.vsc.window.showErrorMessage(`Orchestra: could not answer the request: ${errorText(err)}`);
    }
  }

  private async onTaskState(event: CoreEvent): Promise<void> {
    const payload = asRecord(event.payload);
    const to = payload['to'];
    const taskId = event.taskId;
    if (!taskId || typeof to !== 'string') return;
    const first = this.enterState(taskId, payload['from'], to);
    if (!first || !this.shouldShow()) return;

    if (to === 'awaiting_plan_approval') {
      const title = await this.titleOf(taskId);
      const choice = await this.vsc.window.showInformationMessage(
        `Orchestra: the plan for "${title}" is ready`,
        APPROVE_PLAN,
        OPEN_BOARD,
      );
      if (this.disposed) return;
      if (choice === APPROVE_PLAN) return this.approvePlan(taskId, title);
      if (choice === OPEN_BOARD) return this.open(taskId, 'plan');
    } else if (to === 'awaiting_user_review') {
      const title = await this.titleOf(taskId);
      // No merge button: that decision needs the diff.
      const choice = await this.vsc.window.showInformationMessage(
        `Orchestra: "${title}" is ready for review`,
        OPEN_BOARD,
      );
      if (!this.disposed && choice === OPEN_BOARD) return this.open(taskId, 'diff');
    } else if (to === 'paused') {
      const budget = budgetPauseText(payload);
      // A user pause needs no notice. A budget pause offers only Open Board: the new budget is set on the board.
      if (!budget) return;
      const title = await this.titleOf(taskId);
      const choice = await this.vsc.window.showWarningMessage(
        `Orchestra: "${title}" paused: budget exceeded (${budget})`,
        OPEN_BOARD,
      );
      if (!this.disposed && choice === OPEN_BOARD) return this.open(taskId, 'board');
    }
  }

  private async onSubtaskState(event: CoreEvent): Promise<void> {
    const payload = asRecord(event.payload);
    const to = payload['to'];
    const taskId = event.taskId;
    if (!taskId || typeof to !== 'string') return;
    const id = nonEmpty(payload['subtaskId']) ?? `${taskId}/${nonEmpty(payload['key']) ?? ''}`;
    const first = this.enterState(id, payload['from'], to);
    if (!first || (to !== 'failed' && to !== 'blocked') || !this.shouldShow()) return;

    const key = shown(nonEmpty(payload['key']) ?? id);
    // Retry, Skip and Reassign live on the board.
    const choice = await this.vsc.window.showWarningMessage(`Orchestra: subtask ${key} ${to}`, OPEN_BOARD);
    if (!this.disposed && choice === OPEN_BOARD) return this.open(taskId, 'board');
  }

  private async approvePlan(taskId: string, title: string): Promise<void> {
    try {
      const detail = (await this.coreManager.call('task.get', { taskId })) as TaskDetail;
      if (detail.task.state !== 'awaiting_plan_approval') {
        await this.vsc.window.showInformationMessage(
          `Orchestra: the plan for "${title}" is no longer waiting for approval`,
        );
        return;
      }
      const proposed = detail.plans.filter((p) => p.status === 'proposed');
      const candidates = proposed.length > 0 ? proposed : detail.plans;
      const version = Math.max(...candidates.map((p) => p.version));
      if (!Number.isFinite(version)) {
        await this.vsc.window.showErrorMessage(`Orchestra: the plan for "${title}" has no version to approve`);
        return;
      }
      await this.coreManager.call('plan.approve', { taskId, version });
      await this.vsc.window.showInformationMessage(`Orchestra: approved the plan for "${title}"`);
    } catch (err) {
      await this.vsc.window.showErrorMessage(`Orchestra: could not approve the plan: ${errorText(err)}`);
    }
  }

  private async open(taskId: string, view: UiView): Promise<void> {
    try {
      await this.revealBoard({ taskId, view });
    } catch (err) {
      await this.vsc.window.showErrorMessage(`Orchestra: could not open the board: ${errorText(err)}`);
    }
  }

  /** Task title, looked up once per task; the task id when the lookup fails. */
  private async titleOf(taskId: string): Promise<string> {
    const cached = this.titles.get(taskId);
    if (cached) return cached;
    try {
      const detail = (await this.coreManager.call('task.get', { taskId })) as TaskDetail;
      const raw = nonEmpty(detail.task.title);
      const title = raw === undefined ? undefined : shown(raw);
      if (title) {
        this.titles.set(taskId, title);
        return title;
      }
    } catch {
      // fall through to the id
    }
    return taskId;
  }
}
