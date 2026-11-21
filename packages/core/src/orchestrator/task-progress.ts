import { lastActivityOf, stepOf } from '@orchestra/protocol';
import type {
  AgentEvent,
  LastActivity,
  RunBrief,
  RunRecord,
  SubtaskRecord,
  TaskProgress,
  TaskState,
} from '@orchestra/protocol';
import type { Store, TaskRow } from '../store/index.ts';

/** Newest `run.output` rows read per run to find its last visible activity. */
const OUTPUT_WINDOW = 50;

type OutputRow = { payload_json: string; ts: number };

function lastOf(store: Store, runId: string): LastActivity | undefined {
  const rows = store.db.sqlite
    .prepare(
      `SELECT payload_json, ts FROM events WHERE run_id = ? AND type = 'run.output'
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(runId, OUTPUT_WINDOW) as OutputRow[];
  for (const row of rows) {
    const payload: unknown = JSON.parse(row.payload_json);
    // One malformed row must not break task.list for the whole board.
    if (typeof payload !== 'object' || payload === null) continue;
    const found = lastActivityOf(payload as AgentEvent, row.ts);
    if (found) return found;
  }
  return undefined;
}

/** State a cancelled task was cancelled from, or undefined when no state change recorded it. */
function cancelledFrom(store: Store, taskId: string): TaskState | undefined {
  const rows = store.db.sqlite
    .prepare(`SELECT payload_json FROM events WHERE task_id = ? AND type = 'task.state_changed' ORDER BY seq`)
    .all(taskId) as { payload_json: string }[];
  const changes = rows.map((r) => (JSON.parse(r.payload_json) ?? {}) as { from?: TaskState; to?: TaskState });
  const at = changes.findLastIndex((c) => c.to === 'cancelled');
  const from = changes[at]?.from;
  if (from === undefined || from === 'cancelled') return undefined;
  if (from !== 'paused') return from;
  // Cancelled while paused: the step it was paused from.
  const pausedFrom = changes.slice(0, at).findLast((c) => c.to === 'paused')?.from;
  return pausedFrom === 'paused' || pausedFrom === 'cancelled' ? undefined : pausedFrom;
}

function brief(run: { id: string; kind: RunBrief['kind']; agentId: string; state: RunBrief['state'] }, round?: number): RunBrief {
  return {
    runId: run.id,
    kind: run.kind,
    agentId: run.agentId,
    state: run.state,
    ...(round !== undefined && round > 0 ? { round } : {}),
  };
}

/**
 * Live summary of a task for the board and the detail screen: its coarse step, the latest plan or
 * integrate_fix run, and per subtask the latest run (any kind) with the last visible thing it did.
 * `runs` is every run of the task, oldest first (ULID order); callers already hold them.
 * `task.failedFrom` must already be resolved (legacy rows derive it in TaskService).
 */
export function computeProgress(
  store: Store,
  task: TaskRow,
  subtasks: SubtaskRecord[],
  runs: RunRecord[],
): TaskProgress {
  const step =
    task.state === 'cancelled'
      ? stepOf(cancelledFrom(store, task.id) ?? 'draft')
      : stepOf(task.state, task.pausedFrom, task.failedFrom);

  const latestBySubtask = new Map<string, (typeof runs)[number]>();
  let taskRun: (typeof runs)[number] | undefined;
  for (const run of runs) {
    if (run.subtaskId !== undefined) latestBySubtask.set(run.subtaskId, run);
    else if (run.kind === 'plan' || run.kind === 'integrate_fix') taskRun = run;
  }

  const progress: TaskProgress = {
    step,
    subtasks: subtasks.map((subtask) => {
      const run = latestBySubtask.get(subtask.id);
      const last = run ? lastOf(store, run.id) : undefined;
      return {
        subtaskId: subtask.id,
        key: subtask.key,
        state: subtask.state,
        ...(run ? { run: brief(run, subtask.reviewRound) } : {}),
        ...(last ? { last } : {}),
      };
    }),
  };
  if (taskRun) {
    progress.taskRun = brief(taskRun);
    const taskLast = lastOf(store, taskRun.id);
    if (taskLast) progress.taskLast = taskLast;
  }
  return progress;
}
