import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreEvent, EventType, UiView } from '@orchestra/protocol';
import type { CoreManager } from '../src/core-manager.ts';
import { NotificationController } from '../src/notifications.ts';
import { createMockVscode } from './helpers/mock-vscode.ts';

type Shown = { level: 'info' | 'warn' | 'error'; message: string; items: string[] };
type Call = { method: string; params: unknown };

const ALLOW = { optionId: 'allow', name: 'Allow once', kind: 'allow_once', duration: 'once' };
const ALWAYS = { optionId: 'allow_always', name: 'Always allow in this task', kind: 'allow_always', duration: 'task' };
const REJECT = { optionId: 'reject', name: 'Reject', kind: 'reject_once', duration: 'once' };

let seq = 0;
function ev(type: EventType, taskId: string | null, payload: unknown, runId?: string): CoreEvent {
  return { seq: ++seq, taskId, type, ts: Date.now(), payload, ...(runId ? { runId } : {}) };
}

function permissionRequested(requestId: string, detail?: Record<string, unknown>, tool = 'Bash'): CoreEvent {
  return ev(
    'permission.requested',
    't1',
    { requestId, tool, detail, options: [ALLOW, ALWAYS, REJECT] },
    'r1',
  );
}

function taskState(taskId: string, from: string, to: string): CoreEvent {
  return ev('task.state_changed', taskId, { from, to });
}

function subtaskState(taskId: string, key: string, from: string, to: string): CoreEvent {
  return ev('subtask.state_changed', taskId, { subtaskId: `${taskId}-${key}`, key, from, to });
}

/** Lets fire-and-forget handlers (several awaits deep) run to completion. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

type TaskGetResult = {
  task: { id: string; title: string; state: string };
  plans: Array<{ version: number; status: string }>;
};

function setup(
  opts: {
    detail?: Partial<TaskGetResult['task']> & { plans?: TaskGetResult['plans'] };
    callImpl?: (method: string, params: unknown) => unknown;
    boardVisible?: boolean;
  } = {},
) {
  const vsc = createMockVscode();
  const shown: Shown[] = [];
  const calls: Call[] = [];
  const reveals: Array<{ taskId: string; view?: UiView }> = [];
  let listener: ((e: CoreEvent) => void) | undefined;
  let unsubscribed = false;
  // What the user clicks. A function gets the offered buttons; undefined means the notification is dismissed.
  const state: { pick: ((m: Shown) => string | undefined) | undefined; boardVisible: boolean } = {
    pick: undefined,
    boardVisible: opts.boardVisible ?? false,
  };

  const show = (level: Shown['level']) => async (message: string, ...items: string[]) => {
    const entry = { level, message, items };
    shown.push(entry);
    return state.pick?.(entry);
  };
  vsc.window.showInformationMessage = show('info');
  vsc.window.showWarningMessage = show('warn');
  vsc.window.showErrorMessage = show('error');

  const coreManager = {
    onEvent: (cb: (e: CoreEvent) => void) => {
      listener = cb;
      return () => {
        unsubscribed = true;
      };
    },
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (opts.callImpl) return opts.callImpl(method, params);
      if (method === 'task.get') {
        const p = params as { taskId: string };
        return {
          task: {
            id: p.taskId,
            title: opts.detail?.title ?? 'Add login',
            state: opts.detail?.state ?? 'awaiting_plan_approval',
          },
          plans: opts.detail?.plans ?? [
            { version: 1, status: 'superseded' },
            { version: 2, status: 'proposed' },
          ],
          subtasks: [],
          runs: [],
          reviews: [],
        };
      }
      return null;
    },
  };

  const controller = new NotificationController({
    coreManager: coreManager as unknown as CoreManager,
    vscode: vsc as unknown as typeof vscode,
    isBoardVisible: () => state.boardVisible,
    revealBoard: async (payload) => {
      reveals.push(payload);
    },
  });

  return {
    vsc,
    shown,
    calls,
    reveals,
    state,
    controller,
    emit: (e: CoreEvent) => listener!(e),
    isUnsubscribed: () => unsubscribed,
    rpc: (method: string) => calls.filter((c) => c.method === method),
  };
}

describe('NotificationController: permission requests', () => {
  it('offers allow/reject options plus Open Board, never allow_always', async () => {
    const t = setup();
    t.emit(permissionRequested('p1', { command: 'pnpm test' }));
    await flush();

    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toEqual({
      level: 'warn',
      message: 'Orchestra: Bash wants to run `pnpm test`',
      items: ['Allow once', 'Reject', 'Open Board'],
    });
  });

  it('describes the target by command, then path, then tool name', async () => {
    const t = setup();
    t.emit(permissionRequested('p1', { path: 'src/a.ts' }, 'Write'));
    t.emit(permissionRequested('p2', undefined, 'Fetch'));
    await flush();

    expect(t.shown.map((s) => s.message)).toEqual([
      'Orchestra: Write wants to run `src/a.ts`',
      'Orchestra: Fetch wants to run `Fetch`',
    ]);
  });

  it('clicking an option sends permission.respond with its optionId', async () => {
    const t = setup();
    t.state.pick = () => 'Allow once';
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.rpc('permission.respond')).toEqual([
      { method: 'permission.respond', params: { requestId: 'p1', optionId: 'allow' } },
    ]);
  });

  it('clicking Reject sends the reject optionId', async () => {
    const t = setup();
    t.state.pick = () => 'Reject';
    t.emit(permissionRequested('p1', { command: 'rm -rf x' }));
    await flush();

    expect(t.rpc('permission.respond')[0]?.params).toEqual({ requestId: 'p1', optionId: 'reject' });
  });

  it('Open Board reveals the board on that task and sends no RPC', async () => {
    const t = setup();
    t.state.pick = () => 'Open Board';
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.reveals).toEqual([{ taskId: 't1', view: 'board' }]);
    expect(t.rpc('permission.respond')).toHaveLength(0);
  });

  it('does not call RPC when the request was resolved before the click', async () => {
    const t = setup();
    let click: (v: string) => void = () => {};
    t.vsc.window.showWarningMessage = (message: string, ...items: string[]) => {
      t.shown.push({ level: 'warn', message, items });
      return new Promise<string | undefined>((resolve) => {
        click = resolve;
      });
    };
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();
    t.emit(
      ev('permission.resolved', 't1', { requestId: 'p1', decision: 'reject', decidedBy: 'timeout' }, 'r1'),
    );
    click('Allow once');
    await flush();

    expect(t.rpc('permission.respond')).toHaveLength(0);
    expect(t.shown.at(-1)).toEqual({
      level: 'info',
      message: 'Orchestra: this request was already answered',
      items: [],
    });
  });

  it('shows an error and does not throw when permission.respond fails', async () => {
    const t = setup({
      callImpl: (method) => {
        if (method === 'permission.respond') throw new Error('Not connected to Orchestra core');
        return null;
      },
    });
    t.state.pick = () => 'Allow once';
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.shown.at(-1)).toMatchObject({ level: 'error' });
    expect(t.shown.at(-1)?.message).toContain('Not connected to Orchestra core');
  });
});

describe('NotificationController: plan ready', () => {
  it('announces the plan with the task title and Approve Plan / Open Board', async () => {
    const t = setup();
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();

    expect(t.shown).toEqual([
      {
        level: 'info',
        message: 'Orchestra: the plan for "Add login" is ready',
        items: ['Approve Plan', 'Open Board'],
      },
    ]);
  });

  it('Approve Plan reads task.get then approves the proposed plan version', async () => {
    const t = setup();
    t.state.pick = (m) => (m.items.includes('Approve Plan') ? 'Approve Plan' : undefined);
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();

    const methods = t.calls.map((c) => c.method);
    // One task.get for the title, one fresh read for the version, then the approval.
    expect(methods).toEqual(['task.get', 'task.get', 'plan.approve']);
    expect(t.calls[2]?.params).toEqual({ taskId: 't1', version: 2 });
  });

  it('does not approve when the task is no longer awaiting plan approval', async () => {
    let state = 'awaiting_plan_approval';
    const t = setup({
      callImpl: (method, params) => {
        if (method === 'task.get') {
          return {
            task: { id: (params as { taskId: string }).taskId, title: 'Add login', state },
            plans: [{ version: 2, status: 'approved' }],
          };
        }
        return null;
      },
    });
    t.state.pick = () => 'Approve Plan';
    // Title lookup happens while the state is still awaiting; by the click it has moved on.
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    state = 'running';
    await flush();

    expect(t.rpc('plan.approve')).toHaveLength(0);
    expect(t.shown.at(-1)).toMatchObject({ level: 'info' });
    expect(t.shown.at(-1)?.message).toContain('no longer waiting');
  });

  it('shows an error and does not throw when plan.approve fails', async () => {
    const t = setup({
      callImpl: (method, params) => {
        if (method === 'plan.approve') throw new Error('boom');
        if (method === 'task.get') {
          return {
            task: { id: (params as { taskId: string }).taskId, title: 'Add login', state: 'awaiting_plan_approval' },
            plans: [{ version: 1, status: 'proposed' }],
          };
        }
        return null;
      },
    });
    t.state.pick = () => 'Approve Plan';
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();

    expect(t.shown.at(-1)).toMatchObject({ level: 'error' });
    expect(t.shown.at(-1)?.message).toContain('boom');
  });

  it('Open Board reveals the plan view of that task', async () => {
    const t = setup();
    t.state.pick = () => 'Open Board';
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();

    expect(t.reveals).toEqual([{ taskId: 't1', view: 'plan' }]);
  });

  it('falls back to the task id when the title lookup fails', async () => {
    const t = setup({
      callImpl: () => {
        throw new Error('offline');
      },
    });
    t.emit(taskState('t9', 'planning', 'awaiting_plan_approval'));
    await flush();

    expect(t.shown[0]?.message).toBe('Orchestra: the plan for "t9" is ready');
  });

  it('looks a title up once per task', async () => {
    const t = setup();
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();
    t.emit(taskState('t1', 'integrating', 'awaiting_user_review'));
    await flush();

    expect(t.shown).toHaveLength(2);
    expect(t.rpc('task.get')).toHaveLength(1);
  });
});

describe('NotificationController: review and failures', () => {
  it('review ready offers only Open Board on the diff view', async () => {
    const t = setup();
    t.state.pick = () => 'Open Board';
    t.emit(taskState('t1', 'integrating', 'awaiting_user_review'));
    await flush();

    expect(t.shown).toEqual([
      { level: 'info', message: 'Orchestra: "Add login" is ready for review', items: ['Open Board'] },
    ]);
    expect(t.reveals).toEqual([{ taskId: 't1', view: 'diff' }]);
  });

  it.each(['failed', 'blocked'])('a %s subtask warns with Open Board only', async (to) => {
    const t = setup();
    t.state.pick = () => 'Open Board';
    t.emit(subtaskState('t1', 's2', 'in_progress', to));
    await flush();

    expect(t.shown).toEqual([
      { level: 'warn', message: `Orchestra: subtask s2 ${to}`, items: ['Open Board'] },
    ]);
    expect(t.reveals).toEqual([{ taskId: 't1', view: 'board' }]);
  });

  it('ignores other state changes and unrelated events', async () => {
    const t = setup();
    t.emit(taskState('t1', 'planning', 'running'));
    t.emit(taskState('t1', 'running', 'completed'));
    t.emit(subtaskState('t1', 's1', 'ready', 'in_progress'));
    t.emit(subtaskState('t1', 's1', 'in_review', 'approved'));
    t.emit(ev('run.started', 't1', {}, 'r1'));
    await flush();

    expect(t.shown).toHaveLength(0);
  });
});

describe('NotificationController: budget pause (P2.17)', () => {
  const budgetPaused = (taskId: string, metric: string, current: number, limit: number): CoreEvent =>
    ev('task.state_changed', taskId, {
      from: 'running',
      to: 'paused',
      pausedFrom: 'running',
      reason: `budget_exceeded: ${metric}`,
      metric,
      current,
      limit,
    });

  it('warns with the amounts and offers only Open Board on the board view', async () => {
    const t = setup();
    t.state.pick = () => 'Open Board';
    t.emit(budgetPaused('t1', 'usd', 5.88, 5));
    await flush();

    expect(t.shown).toEqual([
      { level: 'warn', message: 'Orchestra: "Add login" paused: budget exceeded ($5.88 of $5.00)', items: ['Open Board'] },
    ]);
    expect(t.reveals).toEqual([{ taskId: 't1', view: 'board' }]);
    // The money decision stays on the board: no resume RPC from the notification.
    expect(t.rpc('task.resume')).toEqual([]);
  });

  it('uses the metric units for token and duration budgets', async () => {
    const t = setup();
    t.emit(budgetPaused('t1', 'tokens', 12000, 10000));
    t.emit(budgetPaused('t2', 'duration', 620, 600));
    t.emit(budgetPaused('t3', 'usd', 0.02, 0.015));
    await flush();

    expect(t.shown.map((s) => s.message)).toEqual([
      'Orchestra: "Add login" paused: budget exceeded (12000 tokens of 10000 tokens)',
      'Orchestra: "Add login" paused: budget exceeded (620 s of 600 s)',
      'Orchestra: "Add login" paused: budget exceeded ($0.02 of $0.015)',
    ]);
  });

  it('says nothing for a user pause', async () => {
    const t = setup();
    t.emit(ev('task.state_changed', 't1', { from: 'running', to: 'paused', pausedFrom: 'running', reason: 'user pause' }));
    await flush();
    expect(t.shown).toHaveLength(0);
  });

  it('notifies once per pause, and again after the task resumed and paused again', async () => {
    const t = setup();
    t.emit(budgetPaused('t1', 'usd', 5.88, 5));
    t.emit(budgetPaused('t1', 'usd', 5.88, 5));
    await flush();
    expect(t.shown).toHaveLength(1);

    t.emit(taskState('t1', 'paused', 'running'));
    t.emit(budgetPaused('t1', 'usd', 11.2, 11));
    await flush();
    expect(t.shown.map((s) => s.message)).toEqual([
      'Orchestra: "Add login" paused: budget exceeded ($5.88 of $5.00)',
      'Orchestra: "Add login" paused: budget exceeded ($11.20 of $11.00)',
    ]);
  });

  it('follows the focus/board suppression and the setting', async () => {
    const onBoard = setup({ boardVisible: true });
    onBoard.vsc.window.state.focused = true;
    onBoard.emit(budgetPaused('t1', 'usd', 5.88, 5));
    await flush();
    expect(onBoard.shown).toHaveLength(0);

    const off = setup();
    off.vsc.workspace.setSetting('orchestra.notifications', false);
    off.emit(budgetPaused('t1', 'usd', 5.88, 5));
    await flush();
    expect(off.shown).toHaveLength(0);
  });
});

describe('NotificationController: suppression and setting', () => {
  it('shows nothing when the window is focused and the board is visible', async () => {
    const t = setup({ boardVisible: true });
    t.vsc.window.state.focused = true;
    t.emit(permissionRequested('p1', { command: 'ls' }));
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    t.emit(subtaskState('t1', 's1', 'in_progress', 'failed'));
    await flush();

    expect(t.shown).toHaveLength(0);
  });

  it('shows when focused but the board is hidden', async () => {
    const t = setup({ boardVisible: false });
    t.vsc.window.state.focused = true;
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.shown).toHaveLength(1);
  });

  it('shows when the board is visible but the window is not focused', async () => {
    const t = setup({ boardVisible: true });
    t.vsc.window.state.focused = false;
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.shown).toHaveLength(1);
  });

  it('shows nothing when orchestra.notifications is false', async () => {
    const t = setup();
    t.vsc.workspace.setSetting('orchestra.notifications', false);
    t.emit(permissionRequested('p1', { command: 'ls' }));
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    t.emit(taskState('t1', 'integrating', 'awaiting_user_review'));
    t.emit(subtaskState('t1', 's1', 'in_progress', 'failed'));
    await flush();

    expect(t.shown).toHaveLength(0);
    expect(t.calls).toHaveLength(0);
  });

  it('defaults to on when the setting is unset', async () => {
    const t = setup();
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();

    expect(t.shown).toHaveLength(1);
  });
});

describe('NotificationController: dedupe and lifecycle', () => {
  it('notifies once per requestId', async () => {
    const t = setup();
    t.emit(permissionRequested('p1', { command: 'ls' }));
    t.emit(permissionRequested('p1', { command: 'ls' }));
    await flush();
    t.emit(permissionRequested('p1', { command: 'ls' }));
    t.emit(permissionRequested('p2', { command: 'ls' }));
    await flush();

    expect(t.shown).toHaveLength(2);
  });

  it('notifies once per (task, state) until the task leaves that state', async () => {
    const t = setup();
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();
    expect(t.shown).toHaveLength(1);

    // The plan was rejected and re-planned: a genuinely new request for approval.
    t.emit(taskState('t1', 'awaiting_plan_approval', 'planning'));
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    await flush();
    expect(t.shown).toHaveLength(2);
  });

  it('notifies once per (subtask, state)', async () => {
    const t = setup();
    t.emit(subtaskState('t1', 's1', 'in_progress', 'failed'));
    t.emit(subtaskState('t1', 's1', 'in_progress', 'failed'));
    t.emit(subtaskState('t1', 's2', 'in_progress', 'failed'));
    await flush();

    expect(t.shown.map((s) => s.message)).toEqual([
      'Orchestra: subtask s1 failed',
      'Orchestra: subtask s2 failed',
    ]);
  });

  it('a throwing UI call never escapes the event listener, and later events are still handled', async () => {
    const t = setup();
    const original = t.vsc.window.showWarningMessage;
    t.vsc.window.showWarningMessage = () => {
      throw new Error('ui exploded');
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(() => t.emit(permissionRequested('p1', { command: 'ls' }))).not.toThrow();
      await flush();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);

    t.vsc.window.showWarningMessage = original;
    t.emit(permissionRequested('p2', { command: 'pwd' }));
    await flush();
    expect(t.shown.map((s) => s.message)).toEqual(['Orchestra: Bash wants to run `pwd`']);
  });

  it('dispose unsubscribes from core events', () => {
    const t = setup();
    t.controller.dispose();
    expect(t.isUnsubscribed()).toBe(true);
  });
});

describe('NotificationController: replays and agent text (P2.18)', () => {
  it('a replay of old events produces no toasts', async () => {
    const t = setup();
    const before = Date.now() - 60_000;
    // Events from before the controller started (a replay from seq 0, or a board asking for history).
    t.emit({ ...permissionRequested('old-p'), ts: before });
    t.emit({ ...taskState('t1', 'planning', 'awaiting_plan_approval'), ts: before });
    t.emit({ ...subtaskState('t1', 's1', 'in_progress', 'failed'), ts: before });
    await flush();
    expect(t.shown).toEqual([]);
  });

  it('drops an event whose seq it has already seen (a live event delivered again)', async () => {
    const t = setup();
    const failed = subtaskState('t1', 's1', 'in_progress', 'failed');
    t.emit(failed);
    await flush();
    // The same failure replayed after the subtask was retried and failed again under a new seq would notify;
    // a replay of the old seq must not.
    t.emit(subtaskState('t1', 's1', 'failed', 'in_progress'));
    t.emit(failed);
    await flush();
    expect(t.shown.map((s) => s.message)).toEqual(['Orchestra: subtask s1 failed']);
  });

  it('describes a permission by rawInput.command or locations[0].path, as the board and the core do', async () => {
    const t = setup();
    t.emit(permissionRequested('p1', { rawInput: { command: 'npm test' } }));
    t.emit(permissionRequested('p2', { locations: [{ path: 'C:/repo/src/a.ts' }] }, 'Edit'));
    t.emit(permissionRequested('p3', { title: 'whatever' }, 'Fetch'));
    await flush();
    expect(t.shown.map((s) => s.message)).toEqual([
      'Orchestra: Bash wants to run `npm test`',
      'Orchestra: Edit wants to run `C:/repo/src/a.ts`',
      'Orchestra: Fetch wants to run `Fetch`',
    ]);
  });

  it('neutralises markdown links and caps every agent-controlled string at 200 characters', async () => {
    const t = setup({ detail: { title: 'Fix [click](https://evil.example)' } });
    t.emit(permissionRequested('p1', { command: `curl [x](https://evil.example) ${'a'.repeat(300)}` }, '[Bash](x)'));
    t.emit(taskState('t1', 'planning', 'awaiting_plan_approval'));
    t.emit(subtaskState('t1', '[s1](https://evil.example)', 'in_progress', 'failed'));
    await flush();
    const messages = t.shown.map((s) => s.message);
    for (const m of messages) {
      expect(m).not.toMatch(/\[[^\]]*\]\(/);
      expect(m).not.toContain('[');
    }
    expect(messages[0]).toMatch(/^Orchestra: \(Bash\)\(x\) wants to run `curl \(x\)\(https:\/\/evil\.example\) a+…`$/);
    const command = messages[0]!.slice(messages[0]!.indexOf('`') + 1, -1);
    expect(command.length).toBe(200);
    expect(messages).toContain('Orchestra: the plan for "Fix (click)(https://evil.example)" is ready');
    expect(messages).toContain('Orchestra: subtask (s1)(https://evil.example) failed');
    expect(messages).toHaveLength(3);
  });
});

describe('orchestra.notifications setting', () => {
  it('is declared as a boolean defaulting to true', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      contributes: { configuration: { properties: Record<string, { type: string; default: unknown; description: string }> } };
    };
    const setting = pkg.contributes.configuration.properties['orchestra.notifications'];
    expect(setting?.type).toBe('boolean');
    expect(setting?.default).toBe(true);
    expect(setting?.description).toBe(
      'Show native notifications when Orchestra needs you (permissions, plan approval, review, failed subtasks, budget pauses).',
    );
  });
});
