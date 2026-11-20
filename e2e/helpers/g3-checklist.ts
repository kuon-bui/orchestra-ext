/**
 * The G3 checklist (spec 2026-11-18-p3-g3-design.md §5.7): grades one task in the core's orchestra.db, the IntelliJ
 * sandbox's idea.log, the repo, and the driver's run.json. Read-only on all of them. Eight required criteria and
 * five advisory lines; the checks G3 shares with G2 come from g2-checklist.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  type G2Criterion,
  type GitRunner,
  type RunRow,
  checkBudgetResumes,
  checkIntegration,
  checkNoSkip,
  checkParallelImplement,
  checkRepoClean,
  checkRetries,
  checkReviewFixLoop,
  completedEvent,
  gitIn,
  loadTaskRows,
} from './g2-checklist.ts';
import { G3_PARTNER } from './g3-task.ts';

export type G3Criterion = G2Criterion;

/** What the G3 driver writes to run.json and the checklist reads. */
export type G3RunLog = {
  taskId?: string;
  /** The VS Code board showed the task and its state changes without a reload. */
  vscodeSawLiveUpdate?: boolean;
  retried?: Array<{ key?: string; accepted?: boolean }>;
  budgetResumes?: Array<{ metric?: string; current?: number; limit?: number; newLimit?: number }>;
};

export type EvaluateG3Options = {
  repo: string;
  /** The task to grade; the latest task of the DB when absent. */
  taskId?: string;
  /** `client_name` of the JetBrains IDE (its full product name). */
  intellijName: string;
  /** `client_name` of VS Code (`vscode.env.appName`). */
  vscodeName: string;
  /** The agent next to agy: implements S2 and reviews S1 (default `G3_PARTNER`, 9router). */
  partner?: string;
  /** The IntelliJ sandbox's idea.log. */
  ideaLog: string;
  git?: GitRunner;
  run?: G3RunLog;
};

export type G3Result = {
  pass: boolean;
  taskId: string | null;
  required: G3Criterion[];
  advisory: G3Criterion[];
};

/** Logged by the plugin's DiffOpener after each `ide.openDiff` (spec §5.4.4). */
export const DIFF_LOG_LINE = 'Orchestra: opened diff';

const DONE_STATES = new Set(['approved', 'merged']);
const VERDICTS = new Set(['approve', 'request_changes', 'reject']);

type TaskRow = {
  id: string;
  state: string;
  created_by_kind: string | null;
  created_by_name: string | null;
};

type ReviewRow = { subtask_id: string; round: number; verdict: string; agent_id: string };

export function evaluateG3(dbPath: string, options: EvaluateG3Options): G3Result {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    return evaluate(db, options);
  } finally {
    db.close();
  }
}

function evaluate(db: DatabaseSync, options: EvaluateG3Options): G3Result {
  const { intellijName, vscodeName, run } = options;
  const partner = options.partner ?? G3_PARTNER;
  const columns = 'id, state, created_by_kind, created_by_name';
  const task = (
    options.taskId
      ? db.prepare(`SELECT ${columns} FROM tasks WHERE id = ?`).get(options.taskId)
      : db.prepare(`SELECT ${columns} FROM tasks ORDER BY created_at DESC LIMIT 1`).get()
  ) as TaskRow | undefined;
  const taskId = task?.id ?? null;
  const { runs, subtasks, events, permissions } = loadTaskRows(db, taskId);
  const required: G3Criterion[] = [];
  const advisory: G3Criterion[] = [];

  // 1. shared-board: created in IntelliJ, plan approved in VS Code, and VS Code saw it live.
  {
    const plan = (
      taskId
        ? db
            .prepare(
              "SELECT version, approved_by_kind, approved_by_name FROM plans WHERE task_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
            )
            .get(taskId)
        : undefined
    ) as { version: number; approved_by_kind: string | null; approved_by_name: string | null } | undefined;
    const created = task?.created_by_kind === 'ide' && task.created_by_name === intellijName;
    const approved = plan?.approved_by_kind === 'ide' && plan.approved_by_name === vscodeName;
    const live = run?.vscodeSawLiveUpdate === true;
    required.push({
      id: 'shared-board',
      label: 'Task created in IntelliJ, plan approved in VS Code, VS Code board updated live',
      ok: Boolean(created && approved && live),
      detail: [
        task ? `created by ${client(task.created_by_kind, task.created_by_name)}` : 'task not found',
        plan
          ? `plan v${plan.version} approved by ${client(plan.approved_by_kind, plan.approved_by_name)}`
          : 'no approved plan',
        `VS Code board updated live: ${run === undefined ? 'unknown (no run.json)' : live ? 'yes' : 'no'}`,
      ].join('; '),
    });
  }

  // 2. intellij-permissions: at least one agy question answered by the user in IntelliJ, none timed out.
  {
    const timeouts = permissions.filter((p) => p.decided_by === 'timeout').length;
    const inIntellij = permissions.filter(
      (p) => p.decided_by === 'user' && p.decided_by_kind === 'ide' && p.decided_by_name === intellijName,
    );
    const ofAgy = inIntellij.filter((p) => p.agent_id === 'agy').length;
    required.push({
      id: 'intellij-permissions',
      label: 'Permission questions answered in IntelliJ, one of them from agy, none timed out',
      ok: timeouts === 0 && ofAgy > 0,
      detail: `${permissions.length} questions, ${inIntellij.length} answered in IntelliJ (${ofAgy} from agy), ${timeouts} timed out`,
    });
  }

  // 3. agy-work: S1 agy implements and the partner approves; S2 the partner implements and agy reviews.
  {
    const reviews = (
      taskId
        ? db
            .prepare(
              `SELECT rv.subtask_id, rv.round, rv.verdict, r.agent_id
               FROM reviews rv JOIN runs r ON rv.run_id = r.id JOIN subtasks s ON rv.subtask_id = s.id
               WHERE s.task_id = ? ORDER BY rv.round ASC, r.started_at ASC`,
            )
            .all(taskId)
        : []
    ) as unknown as ReviewRow[];
    const problems: string[] = [];
    const facts: string[] = [];
    const byKey = (key: string) => subtasks.find((s) => s.key === key);
    const work = (id: string) => runs.filter((r) => r.subtask_id === id && (r.kind === 'implement' || r.kind === 'fix'));

    const s1 = byKey('S1');
    if (!s1) problems.push('no subtask S1');
    else {
      const others = agentsOf(work(s1.id).filter((r) => r.agent_id !== 'agy'));
      if (others) problems.push(`S1 implemented by ${others}`);
      if (!work(s1.id).some((r) => r.kind === 'implement' && r.agent_id === 'agy' && r.state === 'succeeded')) {
        problems.push('S1 has no succeeded implement run by agy');
      }
      if (!DONE_STATES.has(s1.state)) problems.push(`S1 is ${s1.state}`);
      const last = reviews.filter((r) => r.subtask_id === s1.id).at(-1);
      if (!last) problems.push('S1 has no review');
      else if (last.agent_id !== partner || last.verdict !== 'approve') {
        problems.push(`S1 last review (round ${last.round}) is ${last.verdict} by ${last.agent_id}`);
      } else facts.push(`S1: agy implemented, ${partner} approved in round ${last.round}`);
    }

    const s2 = byKey('S2');
    if (!s2) problems.push('no subtask S2');
    else {
      const others = agentsOf(work(s2.id).filter((r) => r.agent_id !== partner));
      if (others) problems.push(`S2 implemented by ${others}`);
      if (!work(s2.id).some((r) => r.kind === 'implement' && r.agent_id === partner)) {
        problems.push(`S2 has no implement run by ${partner}`);
      }
      const byAgy = reviews.filter((r) => r.subtask_id === s2.id && r.agent_id === 'agy' && VERDICTS.has(r.verdict));
      if (byAgy.length === 0) problems.push('S2 has no review by agy');
      else facts.push(`S2: ${partner} implemented, agy reviewed (${byAgy.map((r) => r.verdict).join(', ')})`);
    }
    required.push({
      id: 'agy-work',
      label: `agy implemented S1 (approved by ${partner}) and reviewed S2 (implemented by ${partner})`,
      ok: problems.length === 0,
      detail: problems.length === 0 ? facts.join('; ') : problems.join('; '),
    });
  }

  // 4. integration: a verify attempt that ran commands and passed.
  required.push({
    id: 'integration',
    label: 'Integration ok with verify green',
    ...checkIntegration(events, { verified: true }),
  });

  // 5. no-skip
  required.push({ id: 'no-skip', label: 'No subtask skipped', ...checkNoSkip(subtasks, events) });

  // 6. keep-branch-intellij
  {
    const p = completedEvent(events);
    const ok = Boolean(
      p?.reason?.includes('keep_branch') &&
        p.decidedBy?.clientKind === 'ide' &&
        p.decidedBy.clientName === intellijName,
    );
    required.push({
      id: 'keep-branch-intellij',
      label: 'Task completed with keep_branch decided in IntelliJ',
      ok,
      detail: p
        ? `to: completed, reason: ${p.reason ?? 'none'}, decided by ${client(p.decidedBy?.clientKind, p.decidedBy?.clientName)}`
        : `Task is ${task?.state ?? 'missing'}, never completed`,
    });
  }

  // 7. diff-in-intellij
  {
    const log = existsSync(options.ideaLog) ? readFileSync(options.ideaLog, 'utf8') : undefined;
    const line = log
      ?.split(/\r?\n/)
      .filter((l) => l.includes(DIFF_LOG_LINE))
      .at(-1);
    required.push({
      id: 'diff-in-intellij',
      label: 'Diff opened with DiffManager in IntelliJ',
      ok: line !== undefined,
      detail:
        log === undefined
          ? `${options.ideaLog} does not exist`
          : line !== undefined
            ? line.slice(line.indexOf(DIFF_LOG_LINE))
            : `No "${DIFF_LOG_LINE}" line in ${options.ideaLog}`,
    });
  }

  // 8. repo-clean
  required.push({
    id: 'repo-clean',
    label: 'Main repo working tree clean and orchestra branches kept',
    ...checkRepoClean(gitIn(options.repo, options.git), taskId),
  });

  advisory.push({ id: 'parallel', label: 'Implement runs overlapped in time', ...checkParallelImplement(runs) });
  advisory.push({
    id: 'review-fix',
    label: 'Review request_changes followed by a fix run',
    ...checkReviewFixLoop(db, taskId, runs),
  });
  advisory.push({ id: 'models', label: 'Models used per agent', ...modelsByAgent(runs) });
  {
    const check = checkRetries(runs);
    const retried = run?.retried;
    const driver =
      retried === undefined
        ? ''
        : retried.length === 0
          ? '; driver: no retries'
          : `; driver: ${retried.length} ${retried.length === 1 ? 'retry' : 'retries'} (${retried.map((r) => r.key ?? '?').join(', ')})`;
    advisory.push({ id: 'retries', label: 'Retries', ok: check.ok, detail: check.detail + driver });
  }
  {
    const check = checkBudgetResumes(events);
    const resumes = run?.budgetResumes;
    const driver =
      resumes === undefined
        ? ''
        : `; driver: ${resumes.length === 0 ? 'no resumes' : `${resumes.length} ${resumes.length === 1 ? 'resume' : 'resumes'}`}`;
    advisory.push({ id: 'budget-resumes', label: 'Budget pauses resumed', ok: check.ok, detail: check.detail + driver });
  }

  return { pass: required.every((c) => c.ok), taskId, required, advisory };
}

function client(kind: string | null | undefined, name: string | null | undefined): string {
  return kind ? `${kind} "${name ?? ''}"` : 'nobody (no client recorded)';
}

/** Distinct agents of some runs, for a problem message; empty when there are none. */
function agentsOf(runs: RunRow[]): string {
  return Array.from(new Set(runs.map((r) => r.agent_id))).join(', ');
}

/** `agy: m1, m2; 9router: m3` over the runs that recorded a model. agy's model is only recorded, never graded. */
function modelsByAgent(runs: RunRow[]): { ok: boolean; detail: string } {
  const models = new Map<string, Set<string>>();
  for (const r of runs) {
    if (!r.model) continue;
    const set = models.get(r.agent_id) ?? new Set<string>();
    set.add(r.model);
    models.set(r.agent_id, set);
  }
  const parts = Array.from(models.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([agent, set]) => `${agent}: ${Array.from(set).join(', ')}`);
  return { ok: parts.length > 0, detail: parts.length > 0 ? parts.join('; ') : 'No models recorded on runs' };
}
