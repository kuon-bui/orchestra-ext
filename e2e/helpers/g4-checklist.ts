/**
 * The G4 checklist (spec 2026-11-20-p4-design.md §5.7): grades one task in the core's orchestra.db, read-only. The
 * task failed with `main_repo_modified` while it ran, the user continued it, and it carried on to the review without
 * planning again and without losing what was merged. Seven checks, all required; whether the integration branch exists
 * is a git question, so scripts/g4/evidence.mjs asks git and passes the answer in.
 */
import type { DatabaseSync } from 'node:sqlite';
import { parse } from './g2-checklist.ts';

export const G4_CHECK_IDS = [
  'failed_by_main_repo',
  'continued',
  'merged_not_lost',
  'no_replan',
  'reached_review',
  'branch_kept',
  'activity_logged',
] as const;

export type G4CheckId = (typeof G4_CHECK_IDS)[number];
export type G4Check = { id: G4CheckId; ok: boolean; detail: string };
export type G4Result = { pass: boolean; checks: G4Check[] };

export type EvaluateG4Options = {
  /** The task's integration branch exists in the repo (git check by the caller); unknown fails `branch_kept`. */
  branchExists?: boolean;
};

const MAIN_REPO_MODIFIED = 'main_repo_modified';
const USER_CONTINUE = 'user continue';
const REVIEW_STATES = new Set(['awaiting_user_review', 'completed']);

type EventRow = { seq: number; type: string; payload_json: string };
type StateChange = { from?: string; to?: string; reason?: string; subtaskId?: string; changedFiles?: unknown };

export function evaluateG4(db: DatabaseSync, taskId: string, options: EvaluateG4Options = {}): G4Result {
  const task = db.prepare('SELECT state, integration_branch FROM tasks WHERE id = ?').get(taskId) as
    | { state: string; integration_branch: string }
    | undefined;
  const subtasks = db.prepare('SELECT id, key FROM subtasks WHERE task_id = ? ORDER BY key').all(taskId) as Array<{
    id: string;
    key: string;
  }>;
  // Only the event types the checks read: a real run has many large run.output rows.
  const events = db
    .prepare(
      `SELECT seq, type, payload_json FROM events WHERE task_id = ?
         AND type IN ('task.state_changed', 'subtask.state_changed', 'run.started', 'integration.result')
       ORDER BY seq`,
    )
    .all(taskId) as EventRow[];
  const payload = (e: EventRow) => parse<StateChange & { kind?: string; ok?: boolean; scope?: string }>(e.payload_json) ?? {};
  const taskChanges = events.filter((e) => e.type === 'task.state_changed');
  const checks: G4Check[] = [];
  const add = (id: G4CheckId, ok: boolean, detail: string) => checks.push({ id, ok, detail });

  // 1. failed_by_main_repo
  const failure = taskChanges.find((e) => {
    const p = payload(e);
    return p.from === 'running' && p.to === 'failed' && (p.reason ?? '').startsWith(MAIN_REPO_MODIFIED);
  });
  {
    const files = failure ? payload(failure).changedFiles : undefined;
    add(
      'failed_by_main_repo',
      failure !== undefined,
      failure
        ? `seq ${failure.seq}: running → failed (${payload(failure).reason})${Array.isArray(files) ? `, changed files: ${files.join(', ') || 'none'}` : ''}`
        : `No task.state_changed running → failed with reason ${MAIN_REPO_MODIFIED}${task ? ` (task is ${task.state})` : ' (task not found)'}`,
    );
  }

  // 2. continued: the first failed → running (user continue) after that failure.
  const continued = failure
    ? taskChanges.find((e) => {
        const p = payload(e);
        return e.seq > failure.seq && p.from === 'failed' && p.to === 'running' && p.reason === USER_CONTINUE;
      })
    : undefined;
  add(
    'continued',
    continued !== undefined,
    continued
      ? `seq ${continued.seq}: failed → running (${USER_CONTINUE})`
      : failure
        ? `No task.state_changed failed → running with reason "${USER_CONTINUE}" after seq ${failure.seq}`
        : 'No main_repo_modified failure to continue from',
  );

  // 3. merged_not_lost: merged subtasks right before the failure, and right after the continue (the subtasks it
  // revived change state in the same transaction, before the task's own state change).
  {
    const keyOf = new Map(subtasks.map((s) => [s.id, s.key]));
    const mergedAt = (include: (seq: number) => boolean): string[] => {
      const state = new Map<string, string>();
      for (const e of events) {
        if (e.type !== 'subtask.state_changed' || !include(e.seq)) continue;
        const p = payload(e);
        if (p.subtaskId && p.to) state.set(p.subtaskId, p.to);
      }
      return [...state].filter(([, s]) => s === 'merged').map(([id]) => keyOf.get(id) ?? id).sort();
    };
    if (!failure || !continued) {
      add('merged_not_lost', false, 'Needs the main_repo_modified failure and the continue after it');
    } else {
      const before = mergedAt((seq) => seq < failure.seq);
      const after = mergedAt((seq) => seq <= continued.seq);
      const list = (keys: string[]) => `${keys.length} (${keys.join(', ') || 'none'})`;
      add(
        'merged_not_lost',
        after.length >= before.length && before.every((k) => after.includes(k)),
        `merged right before the failure: ${list(before)}; right after the continue: ${list(after)}`,
      );
    }
  }

  // 4. no_replan
  if (!continued) {
    add('no_replan', false, 'No continue event to measure from');
  } else {
    const plans = events.filter((e) => e.seq > continued.seq && e.type === 'run.started' && payload(e).kind === 'plan');
    add(
      'no_replan',
      plans.length === 0,
      plans.length === 0
        ? `No plan run started after the continue (seq ${continued.seq})`
        : `${plans.length} plan run(s) started after the continue: seq ${plans.map((e) => e.seq).join(', ')}`,
    );
  }

  // 5. reached_review
  {
    const last = events.filter((e) => e.type === 'integration.result').at(-1);
    const passed = last !== undefined && payload(last).ok === true;
    const inReview = task !== undefined && REVIEW_STATES.has(task.state);
    add(
      'reached_review',
      inReview && passed,
      `task is ${task?.state ?? 'missing'}; last integration.result: ${
        last ? `seq ${last.seq}, ${payload(last).scope ?? 'no scope'}, ok ${String(payload(last).ok)}` : 'none'
      }`,
    );
  }

  // 6. branch_kept
  {
    const branch = task?.integration_branch ?? '(unknown)';
    add(
      'branch_kept',
      options.branchExists === true,
      options.branchExists === undefined
        ? `Integration branch ${branch} not checked`
        : `Integration branch ${branch} ${options.branchExists ? 'exists' : 'does not exist'}`,
    );
  }

  // 7. activity_logged: a tool call in the run.output of some run of every subtask.
  {
    const counts = db
      .prepare(
        `SELECT s.key AS key, COUNT(e.seq) AS n
           FROM subtasks s
           LEFT JOIN runs r ON r.subtask_id = s.id
           LEFT JOIN events e ON e.run_id = r.id AND e.type = 'run.output'
                              AND json_extract(e.payload_json, '$.kind') = 'tool_call'
          WHERE s.task_id = ?
          GROUP BY s.id ORDER BY s.key`,
      )
      .all(taskId) as Array<{ key: string; n: number }>;
    add(
      'activity_logged',
      counts.length > 0 && counts.every((c) => Number(c.n) > 0),
      counts.length > 0 ? `tool calls per subtask: ${counts.map((c) => `${c.key}: ${c.n}`).join(', ')}` : 'No subtasks',
    );
  }

  return { pass: checks.every((c) => c.ok), checks };
}
