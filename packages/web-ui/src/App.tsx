import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { PlanForecast, TaskBudget } from '@orchestra/protocol';
import type { ContinueOptions, ContinueResult, Notice, ScreenType } from './store/types.ts';
import type { OrchestraStoreInstance } from './store/orchestra-store.ts';
import { noticeOnFailure } from './store/orchestra-store.ts';
import { translations } from './store/i18n.ts';
import type { TranslationDict } from './store/i18n.ts';
import { TaskBoardScreen } from './screens/TaskBoardScreen.tsx';
import { TaskCreateScreen } from './screens/TaskCreateScreen.tsx';
import { PlanApprovalScreen } from './screens/PlanApprovalScreen.tsx';
import { detailTask, TaskDetailScreen } from './screens/TaskDetailScreen.tsx';
import { PermissionScreen } from './screens/PermissionScreen.tsx';
import { ResultReviewScreen } from './screens/ResultReviewScreen.tsx';
import { AgentsScreen } from './screens/AgentsScreen.tsx';
import { ContinueDialog, firstContinueStep, openContinueDialog } from './components/ContinueDialog.tsx';
import type { ContinueStep } from './components/ContinueDialog.tsx';
import { Modal } from './components/Modal.tsx';
import { TESTIDS } from './testids.ts';

/** A notice's text; a failed action's message goes into the translated sentence as is. */
export function noticeText(notice: Notice, t: TranslationDict): string {
  // A function replacer: `$&`, `$1` or `$$` in an error message are not replacement patterns.
  return notice.kind === 'action_failed' ? t.actionFailed.replace('{message}', () => notice.text) : notice.text;
}

/**
 * One `task.continue` call. A failure already raised its notice in the store (which then rethrows), so it comes back
 * as undefined and is not shown twice; a success is `{ ok: true }`; a refusal that needs a decision (main repo,
 * budget, branches) comes back for the Continue dialog to ask about.
 */
export async function tryContinue(
  store: OrchestraStoreInstance,
  taskId: string,
  options?: ContinueOptions,
): Promise<ContinueResult | undefined> {
  try {
    return await store.getState().continueTask(taskId, options);
  } catch {
    return undefined;
  }
}

/**
 * Shown while the core is not reachable. When the host stopped restarting a core that keeps crashing, it says so with
 * the last error; Retry then asks the host to restart it.
 */
export function ConnectionBanner({
  coreCrash,
  t,
  onRetry,
}: {
  coreCrash: { error: string } | null;
  t: TranslationDict;
  onRetry: () => void;
}): React.ReactElement {
  const crashed = coreCrash !== null;
  return (
    <div
      className={`w-full text-xs px-4 py-1.5 flex items-center justify-between gap-3 border-b shrink-0 ${
        crashed ? 'bg-rose-950/90 text-rose-200 border-rose-800' : 'bg-amber-950/90 text-amber-300 border-amber-800'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={`w-2 h-2 shrink-0 rounded-full ${crashed ? 'bg-rose-400' : 'bg-amber-400 animate-ping'}`}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {crashed ? t.coreCrashing : t.coreConnecting}
          {crashed && coreCrash.error ? <span className="block opacity-80">{coreCrash.error}</span> : null}
        </span>
      </div>
      <button
        type="button"
        data-testid={TESTIDS.connectionRetry}
        onClick={onRetry}
        className="shrink-0 underline hover:text-amber-100 cursor-pointer"
      >
        {t.retry}
      </button>
    </div>
  );
}

export function App({ store }: { store: OrchestraStoreInstance }): React.ReactElement {
  const state = useStore(store);
  const t = translations[state.language];

  useEffect(() => {
    void store.getState().fetchTasks();
    void store.getState().fetchAgents();
  }, [store]);

  // The forecast of the plan on the approval screen, per version; an older core has none and the screen shows none.
  const planTaskId = state.activeTask?.task.id;
  const planVersion = state.activeTask?.plans.at(-1)?.version;
  const forecastKey = planTaskId !== undefined && planVersion !== undefined ? `${planTaskId}:${planVersion}` : undefined;
  const [forecast, setForecast] = useState<{ key: string; rows: PlanForecast[] } | null>(null);
  useEffect(() => {
    if (state.currentScreen !== 'plan' || forecastKey === undefined || planTaskId === undefined || planVersion === undefined) {
      return;
    }
    let live = true;
    void store
      .getState()
      .fetchForecast(planTaskId, planVersion)
      .then((rows) => {
        if (live) setForecast({ key: forecastKey, rows });
      });
    return () => {
      live = false;
    };
  }, [store, state.currentScreen, forecastKey, planTaskId, planVersion]);

  // controlTask records a failure in the store's `error`; the rejection itself is not needed here.
  const pauseTask = (taskId: string) => void store.getState().controlTask(taskId, 'pause').catch(() => {});
  const resumeTask = (taskId: string, budget?: TaskBudget) =>
    void store.getState().controlTask(taskId, 'resume', budget).catch(() => {});
  // Subtask and run actions: a failure (the subtask moved on, the core refused) shows as a notice.
  const retrySubtask = (id: string) => noticeOnFailure(store, store.getState().retrySubtask(id));
  const skipSubtask = (id: string, reason?: string) => noticeOnFailure(store, store.getState().skipSubtask(id, reason));
  const reassignSubtask = (id: string, agent: string) =>
    noticeOnFailure(store, store.getState().reassignSubtask(id, agent));
  // Continue (board card and task screen): a task with model pins asks to keep or unpin them first, then a failure
  // before planning asks for the planner; any other runs at once and opens the one dialog only when the core needs a
  // decision. A second click while it runs is ignored.
  const [continueDialog, setContinueDialog] = useState<{ taskId: string; step: ContinueStep } | null>(null);
  const continuing = useRef(new Set<string>());
  const continueTask = (id: string) => {
    if (continuing.current.has(id)) return;
    const first = firstContinueStep(store.getState().tasks.find((task) => task.id === id));
    if (first) {
      setContinueDialog((cur) => openContinueDialog(cur, { taskId: id, step: first }));
      return;
    }
    continuing.current.add(id);
    void tryContinue(store, id)
      .then((res) => {
        // A late answer for this task never replaces the dialog open for another one.
        if (res && !res.ok) setContinueDialog((cur) => openContinueDialog(cur, { taskId: id, step: res }));
      })
      .finally(() => continuing.current.delete(id));
  };
  const cancelRun = useCallback(
    (id: string) => noticeOnFailure(store, store.getState().cancelRun(id)),
    [store],
  );
  const openPermission = useCallback((requestId: string) => store.getState().showPermission(requestId), [store]);

  const navItems: Array<{ id: ScreenType; label: string }> = [
    { id: 'board', label: t.board },
    { id: 'create', label: t.createTask },
    { id: 'plan', label: t.plan },
    { id: 'result', label: t.result },
    { id: 'agents', label: t.agents },
  ];

  return (
    <div className="flex flex-col h-screen w-full bg-neutral-950 text-neutral-100 overflow-hidden text-xs">
      {!state.connected && (
        <ConnectionBanner coreCrash={state.coreCrash} t={t} onRetry={() => void store.getState().retryConnection()} />
      )}

      {/* Header bar */}
      {/* flex-wrap and min-w-0: in a narrow sidebar the tabs wrap instead of scrolling the page sideways. */}
      <header className="flex flex-wrap min-w-0 items-center justify-between gap-y-1 px-4 py-2 bg-neutral-900 border-b border-neutral-800 shrink-0">
        <div className="flex flex-wrap min-w-0 items-center gap-x-4 gap-y-1">
          <div className="flex items-center gap-2 font-bold text-sm text-neutral-100">
            <span className="w-2.5 h-2.5 rounded-full bg-blue-500 shadow-sm" />
            <span>Orchestra</span>
          </div>

          <nav className="flex flex-wrap min-w-0 items-center gap-1">
            {navItems.map((item) => {
              const isActive = state.currentScreen === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={TESTIDS.navTab(item.id)}
                  onClick={() => store.getState().navigate(item.id)}
                  className={`px-3 py-1 rounded transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-neutral-800 text-neutral-100 font-semibold'
                      : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/40'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex min-w-0 items-center gap-3">
          {state.activeTask && (
            <div className="flex min-w-0 items-center gap-1.5 font-mono text-neutral-400">
              <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-emerald-400" />
              <span className="truncate">{state.activeTask.task.title}</span>
            </div>
          )}

          {/* Language toggle */}
          <button
            type="button"
            onClick={() => store.getState().setLanguage(state.language === 'en' ? 'vi' : 'en')}
            className="px-2 py-0.5 rounded border border-neutral-800 text-neutral-400 hover:text-neutral-200 hover:border-neutral-700 font-mono text-xs cursor-pointer"
          >
            {state.language.toUpperCase()}
          </button>
        </div>
      </header>

      {/* Dismissible Notices */}
      {state.notices.length > 0 && (
        <div className="px-4 pt-2 space-y-1 shrink-0">
          {state.notices.map((n) => (
            <div
              key={n.seq}
              data-testid={TESTIDS.notice}
              className={`p-2.5 rounded border text-xs flex items-center justify-between gap-3 ${
                n.kind === 'budget_exceeded' || n.kind === 'permission_rejected' || n.kind === 'action_failed'
                  ? 'bg-rose-950/80 border-rose-800 text-rose-200'
                  : 'bg-amber-950/80 border-amber-800 text-amber-200'
              }`}
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {noticeText(n, t)}
              </span>
              <button
                type="button"
                onClick={() => store.getState().dismissNotice(n.seq)}
                className="text-neutral-400 hover:text-neutral-100 text-xs px-1.5 py-0.5 rounded border border-neutral-700/60 cursor-pointer"
              >
                {t.dismiss}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Main Content Area */}
      <main className="flex-1 overflow-y-auto p-4 max-w-6xl w-full mx-auto">
        {state.currentScreen === 'board' && (
          <TaskBoardScreen
            tasks={state.tasks}
            activeTaskId={state.activeTaskId}
            subtasks={state.activeTask?.subtasks ?? []}
            onSelectTask={(id) => noticeOnFailure(store, store.getState().openTask(id))}
            onContinueTask={continueTask}
            onNewTask={() => store.getState().navigate('create')}
            onRetrySubtask={retrySubtask}
            onSkipSubtask={skipSubtask}
            onReassignSubtask={reassignSubtask}
            pauses={state.pauses}
            onPauseTask={pauseTask}
            onResumeTask={resumeTask}
            t={t}
          />
        )}

        {state.currentScreen === 'create' && (
          <TaskCreateScreen
            key={state.taskPrefill?.key ?? 0}
            initialDescription={state.taskPrefill?.description}
            onSubmit={async (input) => {
              await store.getState().createTask(input);
            }}
            onCancel={() => store.getState().navigate('board')}
            agents={state.agents}
            t={t}
          />
        )}

        {state.currentScreen === 'plan' && state.activeTask && (
          <PlanApprovalScreen
            task={state.activeTask.task}
            plan={
              state.activeTask.plans.length > 0
                ? state.activeTask.plans[state.activeTask.plans.length - 1]!.body
                : { summary: 'No plan yet', subtasks: [] }
            }
            version={
              state.activeTask.plans.length > 0
                ? state.activeTask.plans[state.activeTask.plans.length - 1]!.version
                : 1
            }
            onApprove={async () => {
              const version = state.activeTask?.plans.at(-1)?.version ?? 1;
              await store.getState().approvePlan(state.activeTask!.task.id, version);
            }}
            onEdit={() => {}}
            forecast={forecast && forecast.key === forecastKey ? forecast.rows : []}
            t={t}
          />
        )}

        {state.currentScreen === 'task' && (
          <TaskDetailScreen
            detail={state.activeTask}
            view={state.detail}
            task={detailTask(state.tasks, state.detail?.taskId, state.activeTask?.task)}
            pause={state.detail ? state.pauses[state.detail.taskId] : undefined}
            onBack={() => store.getState().navigate('board')}
            onPause={pauseTask}
            onResume={resumeTask}
            onContinue={continueTask}
            onCancel={(id) => noticeOnFailure(store, store.getState().controlTask(id, 'cancel'))}
            onCancelRun={cancelRun}
            onRetrySubtask={retrySubtask}
            onSkipSubtask={skipSubtask}
            onReassignSubtask={reassignSubtask}
            onOpenPermission={openPermission}
            onOpenPlan={() => store.getState().navigate('plan')}
            onOpenResult={() => store.getState().navigate('result')}
            t={t}
          />
        )}

        {state.currentScreen === 'result' && state.activeTask && (
          <ResultReviewScreen
            detail={state.activeTask}
            diffs={state.diffs}
            onDecide={async (decision, feedback) => {
              await store.getState().decideReview(state.activeTask!.task.id, decision, feedback);
            }}
            onOpenDiff={(diff) => {
              void store.getState().openDiff(diff.path, diff.leftRef, diff.rightRef);
            }}
            onOpenFile={(path, line) => {
              void store.getState().openFile(path, line);
            }}
            onRetrySubtask={retrySubtask}
            onSkipSubtask={skipSubtask}
            onReassignSubtask={reassignSubtask}
            pause={state.pauses[state.activeTask.task.id]}
            onPauseTask={pauseTask}
            onResumeTask={resumeTask}
            t={t}
          />
        )}

        {state.currentScreen === 'agents' && (
          <AgentsScreen
            agents={state.agents}
            onRefresh={() => store.getState().fetchAgents()}
            onCheckHealth={() => store.getState().checkAgents()}
            t={t}
          />
        )}
      </main>

      {continueDialog && (
        <ContinueDialog
          key={continueDialog.taskId}
          taskId={continueDialog.taskId}
          task={state.tasks.find((task) => task.id === continueDialog.taskId)}
          agents={state.agents}
          initial={continueDialog.step}
          onContinue={(id, options) => tryContinue(store, id, options)}
          onClose={() => setContinueDialog(null)}
          t={t}
        />
      )}

      {/* Blocking Permission Modal */}
      <Modal
        title={t.permissionTitle}
        isOpen={state.pendingPermissionRequest !== null}
        onClose={() => {}}
      >
        {state.pendingPermissionRequest && (
          <PermissionScreen
            request={state.pendingPermissionRequest}
            onRespond={async (reqId, optId) => {
              await store.getState().respondPermission(reqId, optId);
            }}
            t={t}
          />
        )}
      </Modal>
    </div>
  );
}
