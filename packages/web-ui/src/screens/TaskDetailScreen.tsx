import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PlanRecord, TaskBudget, TaskDetail, TaskRecord, TaskState } from '@orchestra/protocol';
// Not the package barrel: it compiles Ajv validators, which the webview CSP (no 'unsafe-eval') rejects.
import { stepOf } from '@orchestra/protocol/progress';
import { ActivityLog, isActiveRun } from '../components/ActivityLog.tsx';
import { Badge } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { useStableHandler } from '../components/stable-handler.ts';
import { Modal } from '../components/Modal.tsx';
import { StepBar } from '../components/StepBar.tsx';
import {
  fill,
  HEADING,
  IntegrationBlock,
  PlanSummary,
  SECTION,
  SubtaskBlock,
} from '../components/TaskBlocks.tsx';
import type { Actions } from '../components/TaskBlocks.tsx';
import { PAUSABLE_STATES, TaskControls } from '../components/TaskControls.tsx';
import { failReasonText, stateBadgeVariant } from '../components/task-status.ts';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import { buildTaskTimeline, reuseTimeline, spentOf } from '../store/timeline.ts';
import type { TaskTimeline } from '../store/timeline.ts';
import type { PauseInfo, TaskDetailView } from '../store/types.ts';

const ENDED: readonly TaskState[] = ['completed', 'cancelled', 'failed'];

/**
 * The task the header shows: the board's card (`tasks[]`, kept live: state, progress, failure) and, without one, the
 * task `task.get` returned, if it is the one on screen.
 */
export function detailTask(
  tasks: TaskRecord[],
  taskId: string | undefined,
  fetched?: TaskRecord,
): TaskRecord | undefined {
  if (!taskId) return undefined;
  return tasks.find((t) => t.id === taskId) ?? (fetched?.id === taskId ? fetched : undefined);
}

/** `40 s`, `6 min`, `1 h 5 min`. */
function duration(sec: number, t: TranslationDict): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return fill(t.unitSeconds, { n: String(s) });
  const m = Math.floor(s / 60);
  if (m < 60) return fill(t.durationMinutes, { m: String(m) });
  return fill(t.durationHours, { h: String(Math.floor(m / 60)), m: String(m % 60) });
}

/** The current time, refreshed every 30 s while `ticking`. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/** `$0.84 / $5.00` (or `$0.84` without a dollar budget), then tokens and time against their limits when set. */
function spendTexts(
  task: TaskRecord,
  timeline: TaskTimeline,
  elapsedSec: number,
  t: TranslationDict,
): { cost: string; tokens?: string; elapsed: string } {
  const spent = spentOf(timeline);
  const budget: TaskBudget = task.budget ?? {};
  const usd = `$${spent.usd.toFixed(2)}`;
  return {
    cost: budget.maxUsd !== undefined ? `${usd} / $${budget.maxUsd.toFixed(2)}` : usd,
    ...(budget.maxTokens !== undefined
      ? { tokens: fill(t.unitTokens, { n: `${spent.tokens} / ${budget.maxTokens}` }) }
      : {}),
    elapsed:
      budget.maxDurationSec !== undefined
        ? `${duration(elapsedSec, t)} / ${duration(budget.maxDurationSec, t)}`
        : duration(elapsedSec, t),
  };
}

/** The plan the task runs: the latest approved one, else the latest proposed. */
function currentPlan(plans: PlanRecord[]): PlanRecord | undefined {
  return plans.filter((p) => p.status === 'approved').at(-1) ?? plans.at(-1);
}

/**
 * The task screen (spec §5.2): a header with the task's state, cost, time, steps and controls, then the planning,
 * each subtask and the integration, each with the log of its runs. `task` is the live card (see `detailTask`);
 * `detail` (task.get) and `view` (the task's events) are the store's `activeTask` and `detail`.
 */
export function TaskDetailScreen({
  detail,
  view,
  task,
  pause,
  now: fixedNow,
  onBack,
  onPause,
  onResume,
  onContinue,
  onCancel,
  onCancelRun,
  onRetrySubtask,
  onSkipSubtask,
  onReassignSubtask,
  onOpenPermission,
  onOpenPlan,
  onOpenResult,
  t,
}: {
  detail: TaskDetail | null;
  view: TaskDetailView | null;
  task: TaskRecord | undefined;
  pause?: PauseInfo;
  /** Fixes the clock (tests); otherwise the elapsed time follows the real one. */
  now?: number;
  onBack: () => void;
  onPause: (taskId: string) => void;
  onResume: (taskId: string, budget?: TaskBudget) => void;
  onContinue: (taskId: string) => void;
  onCancel: (taskId: string) => void;
  onCancelRun: (runId: string) => void;
  onRetrySubtask: (subtaskId: string) => void;
  onSkipSubtask: (subtaskId: string, reason?: string) => void;
  onReassignSubtask: (subtaskId: string, agentId: string) => void;
  onOpenPermission: (requestId: string) => void;
  onOpenPlan: () => void;
  onOpenResult: () => void;
  t: TranslationDict;
}): React.ReactElement {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const ready = detail && view && task && detail.task.id === view.taskId && task.id === view.taskId;
  const ended = !task || ENDED.includes(task.state);
  const clock = useNow(fixedNow === undefined && !ended);
  const now = fixedNow ?? clock;
  // Rebuilt only when the task's runs or events change, not on every store update the screen sees.
  // Blocks and lines that did not change keep their objects, so only the run that got an event renders again.
  const previous = useRef<TaskTimeline | null>(null);
  const timeline = useMemo(() => {
    if (!ready) return null;
    const next = reuseTimeline(previous.current, buildTaskTimeline(detail, view.events, view.legacy));
    previous.current = next;
    return next;
  }, [ready, detail, view?.events, view?.legacy]);
  // Whatever the host passes, the handlers the log gets keep their identity (the app builds new lambdas per render).
  const cancelRun = useStableHandler(onCancelRun);
  const openPermission = useStableHandler(onOpenPermission);
  const actions = useMemo<Actions>(
    () => ({ onCancelRun: cancelRun, onOpenPermission: openPermission }),
    [cancelRun, openPermission],
  );

  const back = (
    <button
      type="button"
      data-testid={TESTIDS.detailBack}
      onClick={onBack}
      className="text-blue-300 hover:text-blue-200 cursor-pointer"
    >
      {t.backToBoard}
    </button>
  );
  if (!ready || !timeline) {
    return (
      <div data-testid={TESTIDS.taskDetail} className="flex flex-col gap-3 min-w-0">
        {back}
        <p className="text-neutral-400">{t.detailLoading}</p>
      </div>
    );
  }

  const lastTs = view.events.at(-1)?.ts ?? 0;
  const end = ended ? Math.max(task.updatedAt, lastTs) : now;
  const spend = spendTexts(task, timeline, (end - task.createdAt) / 1000, t);
  const step = task.progress?.step ?? stepOf(task.state, undefined, task.failedFrom);
  const plan = currentPlan(detail.plans);
  const planningActive = timeline.planning.some((b) => isActiveRun(b.run));

  return (
    <div data-testid={TESTIDS.taskDetail} className="flex flex-col gap-3 min-w-0">
      <section className="min-w-0 space-y-2 pb-3 border-b border-neutral-800">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {back}
          <Badge variant={stateBadgeVariant(task.state)}>{task.state}</Badge>
          <span className="min-w-0 font-mono text-neutral-400 [overflow-wrap:anywhere]">
            {task.integrationBranch}
          </span>
        </div>
        <h2
          data-testid={TESTIDS.detailTitle}
          className="text-sm font-semibold text-neutral-100 [overflow-wrap:anywhere]"
        >
          {task.title}
        </h2>
        <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-neutral-400">
          <span data-testid={TESTIDS.detailCost}>{spend.cost}</span>
          {spend.tokens && <span>{spend.tokens}</span>}
          <span data-testid={TESTIDS.detailElapsed}>{spend.elapsed}</span>
        </div>
        <StepBar taskId={task.id} step={step} state={task.state} t={t} />
        {task.state === 'failed' && task.failedReason && (
          <p
            data-testid={TESTIDS.taskFailedReason(task.id)}
            className="text-rose-300 [overflow-wrap:anywhere]"
          >
            {failReasonText(task.failedReason, t)}
          </p>
        )}
        {(PAUSABLE_STATES.includes(task.state) || task.state === 'paused') && (
          <TaskControls
            taskId={task.id}
            state={task.state}
            pause={pause}
            createdAt={task.createdAt}
            onPause={onPause}
            onResume={onResume}
            t={t}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          {task.state === 'failed' && task.failedFrom && (
            <Button
              size="sm"
              variant="primary"
              data-testid={TESTIDS.taskContinue(task.id)}
              onClick={() => onContinue(task.id)}
            >
              {t.continueTask}
            </Button>
          )}
          {!ended && (
            <Button
              size="sm"
              variant="outline"
              data-testid={TESTIDS.taskCancel}
              onClick={() => setConfirmCancel(true)}
            >
              {t.cancelTask}
            </Button>
          )}
        </div>
        {view.legacy && <p className="text-neutral-500">{t.legacyLog}</p>}
      </section>

      <section data-testid={TESTIDS.planningBlock} className={SECTION}>
        {step !== 'plan' && plan ? (
          // Past the plan step the block folds into the plan (open while a plan run is still going).
          <details open={planningActive || undefined} className="min-w-0 space-y-2">
            <summary className={`${HEADING} cursor-pointer select-none`}>
              {plan.status === 'approved' ? t.approvedPlan : t.proposedPlan} · {plan.body.subtasks.length}{' '}
              {t.subtasks}
            </summary>
            <PlanSummary plan={plan} t={t} />
            {timeline.planning.length > 0 && <ActivityLog blocks={timeline.planning} {...actions} t={t} />}
          </details>
        ) : (
          <>
            <h3 className={HEADING}>{t.planningBlock}</h3>
            <ActivityLog blocks={timeline.planning} {...actions} t={t} />
          </>
        )}
        {task.state === 'awaiting_plan_approval' && (
          <Button size="sm" variant="primary" onClick={onOpenPlan}>
            {t.plan}
          </Button>
        )}
      </section>

      {timeline.subtasks.map((block) => (
        <SubtaskBlock
          key={block.subtask.id}
          block={block}
          actions={actions}
          onRetry={onRetrySubtask}
          onSkip={onSkipSubtask}
          onReassign={onReassignSubtask}
          t={t}
        />
      ))}

      <IntegrationBlock task={task} timeline={timeline} onOpenResult={onOpenResult} actions={actions} t={t} />

      <Modal title={t.cancelTask} isOpen={confirmCancel} onClose={() => setConfirmCancel(false)}>
        <div className="space-y-4 text-xs">
          <p className="text-neutral-300">{t.cancelTaskConfirm}</p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-800">
            <Button variant="ghost" onClick={() => setConfirmCancel(false)}>
              {t.back}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                onCancel(task.id);
                setConfirmCancel(false);
              }}
            >
              {t.cancelTask}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
