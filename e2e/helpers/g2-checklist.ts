import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

export type G2Criterion = {
  id: string;
  label?: string;
  ok: boolean;
  detail: string;
  branches?: string[];
};

export type G2Result = {
  pass: boolean;
  taskId: string | null;
  required: G2Criterion[];
  advisory: G2Criterion[];
};

export type GitRunner = {
  git: (args: string[]) => string;
};

export type EvaluateG2Options = {
  repoPath?: string;
  taskId?: string;
  ideName?: string;
  diffEvidence?: { tabTitle: string; screenshot: string };
  gitRunner?: GitRunner;
  strict?: boolean;
};

/** The outcome of one shared check; the G2 and G3 checklists give it their own id and label. */
export type Check = { ok: boolean; detail: string; branches?: string[] };

export type RunRow = {
  id: string;
  subtask_id: string | null;
  kind: string;
  agent_id: string;
  state: string;
  started_at: number | null;
  ended_at: number | null;
  model: string | null;
};

type TaskRow = {
  id: string;
  title: string;
  state: string;
  integration_json: string | null;
  created_by_kind: string | null;
  created_by_name: string | null;
};

export type SubtaskRow = {
  id: string;
  key: string;
  state: string;
};

export type PermissionRow = {
  id: string;
  run_id: string;
  agent_id: string;
  tool: string;
  decision: string | null;
  decided_by: string | null;
  decided_by_kind: string | null;
  decided_by_name: string | null;
};

export type EventRow = { type: string; payload_json: string };

/** Runs, subtasks, events (oldest first) and permission questions of one task. */
export type TaskRows = {
  runs: RunRow[];
  subtasks: SubtaskRow[];
  events: EventRow[];
  permissions: PermissionRow[];
};

export const parse = <T>(json: string): T | undefined => {
  try {
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
};

export function loadTaskRows(db: DatabaseSync, taskId: string | null): TaskRows {
  if (!taskId) return { runs: [], subtasks: [], events: [], permissions: [] };
  const runs = db
    .prepare(
      'SELECT id, subtask_id, kind, agent_id, state, started_at, ended_at, model FROM runs WHERE task_id = ? ORDER BY started_at ASC',
    )
    .all(taskId) as unknown as RunRow[];
  const subtasks = db
    .prepare('SELECT id, key, state FROM subtasks WHERE task_id = ?')
    .all(taskId) as unknown as SubtaskRow[];
  const events = db
    .prepare('SELECT type, payload_json FROM events WHERE task_id = ? ORDER BY seq ASC')
    .all(taskId) as unknown as EventRow[];
  const permissions = db
    .prepare(
      `SELECT p.id, p.run_id, r.agent_id, p.tool, p.decision, p.decided_by, p.decided_by_kind, p.decided_by_name
       FROM permission_requests p JOIN runs r ON p.run_id = r.id
       WHERE r.task_id = ?`,
    )
    .all(taskId) as unknown as PermissionRow[];
  return { runs, subtasks, events, permissions };
}

/** `git` in `repoPath`, or null when there is no repo or git fails. */
export function gitIn(repoPath: string | undefined, runner?: GitRunner): (args: string[]) => string | null {
  return (args) => {
    if (runner) return runner.git(args);
    if (!repoPath) return null;
    try {
      return execFileSync('git', args, {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch {
      return null;
    }
  };
}

/** Some `integration.result` has `ok: true`; with `verified`, it is a whole verify attempt that ran commands. */
export function checkIntegration(events: EventRow[], options: { verified?: boolean } = {}): Check {
  const ok = events.some((e) => {
    if (e.type !== 'integration.result') return false;
    const p = parse<{ ok?: boolean; scope?: string; commands?: unknown }>(e.payload_json);
    if (p?.ok !== true) return false;
    if (!options.verified) return true;
    return p.scope === 'attempt' && Array.isArray(p.commands) && p.commands.length > 0;
  });
  const what = options.verified ? 'integration.result ok:true with verify commands' : 'integration.result with ok:true';
  return { ok, detail: ok ? `Found ${what}` : `No ${what} found` };
}

export function checkNoSkip(subtasks: SubtaskRow[], events: EventRow[]): Check {
  const skippedSubtasks = subtasks.filter((s) => s.state === 'skipped');
  const skippedEvents = events.filter((e) => {
    if (e.type !== 'subtask.state_changed') return false;
    const p = parse<{ to?: string }>(e.payload_json);
    return p?.to === 'skipped';
  });
  const ok = skippedSubtasks.length === 0 && skippedEvents.length === 0;
  return {
    ok,
    detail: ok
      ? 'No subtasks were skipped'
      : `Skipped subtasks: ${skippedSubtasks.map((s) => s.key).join(', ') || 'recorded in events'}`,
  };
}

/** The main working tree is clean and at least one `orchestra/*` branch of the task is kept. */
export function checkRepoClean(git: (args: string[]) => string | null, taskId: string | null): Check {
  const status = git(['status', '--porcelain']);
  const statusClean = status !== null && status.trim() === '';
  const branchesOut = git(['branch', '--list', 'orchestra/*']);
  const branches =
    branchesOut === null
      ? []
      : branchesOut
          .split(/\r?\n/)
          .map((b) => b.trim().replace(/^[*+]\s*/, ''))
          .filter(Boolean);
  const ofTask = taskId ? branches.filter((b) => b.includes(taskId)) : [];
  return {
    ok: Boolean(statusClean && ofTask.length > 0),
    detail: `Working tree clean: ${statusClean ? 'yes' : 'no'}, task branches kept: ${ofTask.length}`,
    branches: ofTask,
  };
}

export function checkParallelImplement(runs: RunRow[]): Check {
  const implements_ = runs.filter((r) => r.kind === 'implement');
  for (let i = 0; i < implements_.length; i++) {
    for (let j = i + 1; j < implements_.length; j++) {
      const x = implements_[i]!;
      const y = implements_[j]!;
      if (x.started_at === null || y.started_at === null) continue;
      const xEnd = x.ended_at ?? Number.MAX_SAFE_INTEGER;
      const yEnd = y.ended_at ?? Number.MAX_SAFE_INTEGER;
      if (x.started_at < yEnd && y.started_at < xEnd) {
        const seconds = Math.round((Math.min(xEnd, yEnd) - Math.max(x.started_at, y.started_at)) / 1000);
        return { ok: true, detail: `${x.agent_id} (${x.id}) overlapped with ${y.agent_id} (${y.id}) for ~${seconds}s` };
      }
    }
  }
  return { ok: false, detail: `Found ${implements_.length} implement runs without time overlap` };
}

/** A `request_changes` review followed by a fix run on the same subtask. */
export function checkReviewFixLoop(db: DatabaseSync, taskId: string | null, runs: RunRow[]): Check {
  const reviews = (
    taskId
      ? db
          .prepare(
            `SELECT r.subtask_id, r.run_id, r.round, s.key
             FROM reviews r JOIN subtasks s ON r.subtask_id = s.id
             WHERE s.task_id = ? AND r.verdict = 'request_changes'`,
          )
          .all(taskId)
      : []
  ) as unknown as Array<{ subtask_id: string; run_id: string; round: number; key: string }>;
  const fixes = runs.filter((r) => r.kind === 'fix');
  const pairs = reviews.filter((rev) => {
    const reviewRun = runs.find((r) => r.id === rev.run_id);
    const reviewedAt = reviewRun?.ended_at ?? reviewRun?.started_at ?? 0;
    return fixes.some((f) => f.subtask_id === rev.subtask_id && f.started_at !== null && f.started_at >= reviewedAt);
  });
  return {
    ok: pairs.length > 0,
    detail: `${reviews.length} request_changes reviews, ${fixes.length} fix runs, ${pairs.length} loops`,
  };
}

export function checkModelsUsed(runs: RunRow[]): Check {
  const models = Array.from(new Set(runs.map((r) => r.model).filter((m): m is string => Boolean(m))));
  return {
    ok: models.length > 0,
    detail: models.length > 0 ? `Models: ${models.join(', ')}` : 'No models recorded on runs',
  };
}

/** Subtasks with more than one implement run. Informational: always ok. */
export function checkRetries(runs: RunRow[]): Check {
  const implementBySubtask = new Map<string, number>();
  for (const r of runs.filter((x) => x.kind === 'implement')) {
    if (r.subtask_id) implementBySubtask.set(r.subtask_id, (implementBySubtask.get(r.subtask_id) ?? 0) + 1);
  }
  const retried = Array.from(implementBySubtask.entries()).filter(([, count]) => count > 1);
  return {
    ok: true,
    detail:
      retried.length > 0
        ? `${retried.length} subtask retried (${retried.map(([id, count]) => `${id}: ${count} runs`).join(', ')})`
        : 'No subtasks retried',
  };
}

/**
 * Each budget pause (task.state_changed to paused with a budget reason) and whether a resume to
 * planning/running/integrating followed it (P2.17). Informational only, never required.
 */
export function checkBudgetResumes(events: EventRow[]): Check {
  type StateChange = {
    from?: string;
    to?: string;
    reason?: string;
    metric?: string;
    current?: number;
    limit?: number;
    budget?: Record<string, number>;
  };
  const budgetField: Record<string, string> = { usd: 'maxUsd', tokens: 'maxTokens', duration: 'maxDurationSec' };
  const resumedTo = new Set(['planning', 'running', 'integrating']);
  let pauses = 0;
  const resumes: string[] = [];
  let open: StateChange | undefined;
  for (const e of events) {
    if (e.type !== 'task.state_changed') continue;
    const p = parse<StateChange>(e.payload_json);
    if (!p) continue;
    if (p.to === 'paused') {
      const metric = p.metric ?? /^budget_exceeded:\s*(\w+)/.exec(p.reason ?? '')?.[1];
      open = metric ? { ...p, metric } : undefined;
      if (open) pauses++;
    } else if (open && p.from === 'paused') {
      if (resumedTo.has(p.to ?? '')) {
        const metric = open.metric!;
        const newLimit = p.budget?.[budgetField[metric] ?? ''];
        resumes.push(`${metric} ${open.current ?? '?'} of ${open.limit ?? '?'} -> ${newLimit ?? '?'}`);
      }
      open = undefined;
    }
  }
  return {
    ok: resumes.length === pauses,
    detail:
      pauses === 0
        ? 'No budget pauses'
        : `${pauses} budget pause${pauses === 1 ? '' : 's'}, ${resumes.length} resumed${
            resumes.length > 0 ? ` (${resumes.join('; ')})` : ''
          }`,
  };
}

/** The `task.state_changed` event to `completed`, if any. */
export function completedEvent(
  events: EventRow[],
): { reason?: string; decidedBy?: { clientKind?: string; clientName?: string } } | undefined {
  const event = events.find((e) => e.type === 'task.state_changed' && parse<{ to?: string }>(e.payload_json)?.to === 'completed');
  return event ? (parse(event.payload_json) ?? {}) : undefined;
}

export function evaluateG2(db: DatabaseSync, options: EvaluateG2Options = {}): G2Result {
  const required: G2Criterion[] = [];
  const advisory: G2Criterion[] = [];

  const task = (
    options.taskId
      ? db
          .prepare(
            'SELECT id, title, state, integration_json, created_by_kind, created_by_name FROM tasks WHERE id = ?',
          )
          .get(options.taskId)
      : db
          .prepare(
            'SELECT id, title, state, integration_json, created_by_kind, created_by_name FROM tasks ORDER BY created_at DESC LIMIT 1',
          )
          .get()
  ) as TaskRow | undefined;
  const taskId = task?.id ?? null;
  const { runs, subtasks, events, permissions } = loadTaskRows(db, taskId);

  // 1. created_from_ide
  {
    const isIde = task?.created_by_kind === 'ide';
    const matchesName = options.ideName ? task?.created_by_name === options.ideName : true;
    const ok = Boolean(task && isIde && matchesName);
    required.push({
      id: 'created_from_ide',
      label: 'Task created from IDE client',
      ok,
      detail: task
        ? `created_by_kind: ${task.created_by_kind ?? 'null'}, created_by_name: ${task.created_by_name ?? 'null'}`
        : 'Task not found',
    });
  }

  // 2. plan_approved
  {
    const approvedPlan = (
      taskId
        ? db
            .prepare(
              "SELECT version, author_agent FROM plans WHERE task_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
            )
            .get(taskId)
        : undefined
    ) as { version: number; author_agent: string } | undefined;
    const ok = Boolean(approvedPlan);
    required.push({
      id: 'plan_approved',
      label: 'Plan approved',
      ok,
      detail: approvedPlan
        ? `Plan v${approvedPlan.version} approved (by ${approvedPlan.author_agent})`
        : 'No approved plan found',
    });
  }

  // 3. permission_by_user_in_ide
  {
    const timeoutCount = permissions.filter((p) => p.decided_by === 'timeout').length;
    const userIdePerms = permissions.filter(
      (p) =>
        p.decided_by === 'user' &&
        p.decided_by_kind === 'ide' &&
        (options.ideName ? p.decided_by_name === options.ideName : true),
    );
    const user9routerPerms = userIdePerms.filter((p) => p.agent_id === '9router');
    const ok = timeoutCount === 0 && userIdePerms.length > 0 && user9routerPerms.length > 0;
    required.push({
      id: 'permission_by_user_in_ide',
      label: '>=1 permission decided by user in IDE including 9router, none timed out',
      ok,
      detail: `${permissions.length} total permissions, ${userIdePerms.length} user-decided from IDE (${user9routerPerms.length} for 9router), ${timeoutCount} timed out`,
    });
  }

  // 4. integration_ok
  required.push({ id: 'integration_ok', label: 'integration.result ok:true', ...checkIntegration(events) });

  // 5. no_skip
  required.push({ id: 'no_skip', label: 'No subtask skipped', ...checkNoSkip(subtasks, events) });

  // 6. keep_branch_from_ide
  {
    const p = completedEvent(events);
    let ok = false;
    let detail = 'No completed state change event found';
    if (p) {
      const isKeepBranchReason =
        typeof p.reason === 'string' && (p.reason.includes('keep_branch') || p.reason.includes('review approved'));
      const isIde = p.decidedBy?.clientKind === 'ide';
      const matchesName = options.ideName ? p.decidedBy?.clientName === options.ideName : true;
      ok = Boolean(isKeepBranchReason && isIde && matchesName);
      detail = `to: completed, reason: ${p.reason ?? 'none'}, decidedBy: ${JSON.stringify(p.decidedBy ?? null)}`;
    }
    required.push({ id: 'keep_branch_from_ide', label: 'keep_branch decided from IDE', ok, detail });
  }

  // 7. diff_opened
  {
    const diff = options.diffEvidence;
    const ok = Boolean(diff && diff.tabTitle && diff.tabTitle.includes('orchestra-git:'));
    required.push({
      id: 'diff_opened',
      label: 'Diff tab opened via orchestra-git:',
      ok,
      detail: diff ? `Tab title: "${diff.tabTitle}", screenshot: ${diff.screenshot}` : 'No diff evidence provided',
    });
  }

  // 8. repo_clean_branches_kept
  required.push({
    id: 'repo_clean_branches_kept',
    label: 'Main repo working tree clean and orchestra branches kept',
    ...checkRepoClean(gitIn(options.repoPath, options.gitRunner), taskId),
  });

  advisory.push({
    id: 'parallel_implement',
    label: 'Parallel implement runs overlapped in time',
    ...checkParallelImplement(runs),
  });
  advisory.push({
    id: 'review_fix_loop',
    label: 'Review request_changes followed by fix run',
    ...checkReviewFixLoop(db, taskId, runs),
  });
  advisory.push({ id: 'models_used', label: 'Models recorded across runs', ...checkModelsUsed(runs) });
  advisory.push({ id: 'retries', label: 'Subtask retries recorded', ...checkRetries(runs) });
  advisory.push({ id: 'budget_resumes', label: 'Budget pauses resumed from IDE', ...checkBudgetResumes(events) });

  const requiredOk = required.every((c) => c.ok);
  const strictLoopsOk =
    options.strict === true
      ? (advisory.find((a) => a.id === 'parallel_implement')?.ok ?? false) &&
        (advisory.find((a) => a.id === 'review_fix_loop')?.ok ?? false)
      : true;

  return {
    pass: requiredOk && strictLoopsOk,
    taskId,
    required,
    advisory,
  };
}
