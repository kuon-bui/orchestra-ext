import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { G1_AGENTS, G1_PLANNER } from './g1-task.ts';

export type ChecklistCriterion = {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  branches?: string[];
};

export type ChecklistResult = {
  ok: boolean;
  taskId: string | null;
  criteria: ChecklistCriterion[];
};

export type GitRunner = {
  git: (args: string[]) => string;
};

export type ChecklistOptions = {
  /** Agent that must author the approved plan. */
  planner?: string;
  /** The two agents that must implement in parallel; the second must show permission requests. */
  agents?: readonly [string, string];
  /** Task to evaluate (default: the most recently created one). */
  taskId?: string;
};

type RunRow = {
  id: string;
  subtask_id: string | null;
  kind: string;
  agent_id: string;
  state: string;
  started_at: number | null;
  ended_at: number | null;
};

const parse = <T>(json: string): T | undefined => {
  try {
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
};

/**
 * Evaluates the G1 checklist (docs/handover-g1.md §6) for one task of an Orchestra database and its git repo.
 * Every criterion is read from rows of that task only, so an older task in the same repo cannot satisfy it.
 */
export function evaluateChecklist(
  db: DatabaseSync,
  gitOrRepo?: string | GitRunner,
  options: ChecklistOptions = {},
): ChecklistResult {
  const planner = options.planner ?? G1_PLANNER;
  const [first, second] = options.agents ?? G1_AGENTS;
  const criteria: ChecklistCriterion[] = [];

  const task = (
    options.taskId
      ? db.prepare('SELECT id, state, integration_json FROM tasks WHERE id = ?').get(options.taskId)
      : db.prepare('SELECT id, state, integration_json FROM tasks ORDER BY created_at DESC LIMIT 1').get()
  ) as { id: string; state: string; integration_json: string | null } | undefined;
  const taskId = task?.id ?? null;

  const runs = (
    taskId
      ? db
          .prepare(
            'SELECT id, subtask_id, kind, agent_id, state, started_at, ended_at FROM runs WHERE task_id = ? ORDER BY started_at ASC',
          )
          .all(taskId)
      : []
  ) as unknown as RunRow[];
  const events = (taskId
    ? db.prepare('SELECT type, payload_json FROM events WHERE task_id = ? ORDER BY seq ASC').all(taskId)
    : []) as unknown as Array<{ type: string; payload_json: string }>;

  // 1. Plan by the planner agent
  {
    const plan = (
      taskId
        ? db
            .prepare(
              "SELECT author_agent, version FROM plans WHERE task_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
            )
            .get(taskId)
        : undefined
    ) as { author_agent: string; version: number } | undefined;
    criteria.push({
      id: 'planner',
      label: `Kế hoạch do ${planner} lập`,
      ok: plan?.author_agent === planner,
      detail: plan
        ? `Plan v${plan.version} (approved) bởi agent "${plan.author_agent}"`
        : 'Không có kế hoạch nào được duyệt',
    });
  }

  // 2. Implement runs of both agents that overlap in time
  {
    const implement = runs.filter((r) => r.kind === 'implement');
    const a = implement.filter((r) => r.agent_id === first);
    const b = implement.filter((r) => r.agent_id === second);
    let overlap = '';
    for (const x of a) {
      for (const y of b) {
        if (x.id === y.id) continue;
        if (x.started_at === null || y.started_at === null) continue;
        const xEnd = x.ended_at ?? Number.MAX_SAFE_INTEGER;
        const yEnd = y.ended_at ?? Number.MAX_SAFE_INTEGER;
        if (x.started_at < yEnd && y.started_at < xEnd) {
          const seconds = Math.round((Math.min(xEnd, yEnd) - Math.max(x.started_at, y.started_at)) / 1000);
          overlap = `${first} (${x.id}) chồng ${second} (${y.id}) ~${seconds}s`;
          break;
        }
      }
      if (overlap) break;
    }
    criteria.push({
      id: 'parallel_implement',
      label: `Run implement của ${first} và ${second} chạy chồng thời gian`,
      ok: overlap !== '',
      detail: `${implement.length} run implement (${first}: ${a.length}, ${second}: ${b.length}). ${
        overlap ? `Chồng thời gian: ${overlap}` : 'Không có cặp run nào chạy chồng nhau.'
      }`,
    });
  }

  // 3. A request_changes review followed by a fix run of the same subtask
  {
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
      return fixes.some(
        (f) => f.subtask_id === rev.subtask_id && f.started_at !== null && f.started_at >= reviewedAt,
      );
    });
    criteria.push({
      id: 'review_fix_loop',
      label: 'Có review request_changes rồi run fix cho cùng subtask',
      ok: pairs.length > 0,
      detail: `${reviews.length} review request_changes, ${fixes.length} run fix, ${pairs.length} cặp review→fix${
        pairs.length > 0 ? ` (subtask ${[...new Set(pairs.map((p) => p.key))].join(', ')})` : ''
      }`,
    });
  }

  // 4. integration.result ok:true
  const integrationOk = events.some(
    (e) => e.type === 'integration.result' && parse<{ ok?: boolean }>(e.payload_json)?.ok === true,
  );
  {
    const count = events.filter((e) => e.type === 'integration.result').length;
    criteria.push({
      id: 'integration_ok',
      label: 'integration.result ok:true',
      ok: integrationOk,
      detail: integrationOk
        ? 'Có integration.result với ok:true'
        : `${count} sự kiện integration.result, không có ok:true`,
    });
  }

  // 5. Verify passed, and no subtask was skipped to get there
  {
    const integ = task?.integration_json
      ? parse<{ verifyBlocked?: string; verifyFailed?: boolean }>(task.integration_json)
      : undefined;
    const skipped = (
      taskId ? db.prepare("SELECT key FROM subtasks WHERE task_id = ? AND state = 'skipped'").all(taskId) : []
    ) as unknown as Array<{ key: string }>;
    const ok = integrationOk && !integ?.verifyBlocked && !integ?.verifyFailed && skipped.length === 0;
    criteria.push({
      id: 'verify_passed',
      label: 'Verify xanh trên mọi subtask (không subtask nào bị skip)',
      ok,
      detail: ok
        ? 'Verify xanh, mọi subtask đều đã gộp'
        : `blocked: ${integ?.verifyBlocked ?? false}, failed: ${integ?.verifyFailed ?? false}, skipped: ${
            skipped.map((s) => s.key).join(', ') || 'không'
          }`,
    });
  }

  // 6. keep_branch decision
  {
    const kept = events.some((e) => {
      if (e.type !== 'task.state_changed') return false;
      const p = parse<{ to?: string; reason?: string }>(e.payload_json);
      return p?.to === 'completed' && typeof p.reason === 'string' && p.reason.includes('keep_branch');
    });
    criteria.push({
      id: 'keep_branch',
      label: 'Quyết định keep_branch được áp dụng',
      ok: kept,
      detail: kept
        ? 'task.state_changed → completed với lý do keep_branch'
        : `Không có sự kiện completed với keep_branch (task: ${task?.state ?? 'không có'})`,
    });
  }

  // 7. Tool calls of the second agent went through the broker, and no question was left to time out
  {
    const perms = (
      taskId
        ? db
            .prepare(
              `SELECT r.agent_id, p.tool, p.decision, p.decided_by
               FROM permission_requests p JOIN runs r ON p.run_id = r.id
               WHERE r.task_id = ?`,
            )
            .all(taskId)
        : []
    ) as unknown as Array<{ agent_id: string; tool: string; decision: string | null; decided_by: string | null }>;
    const ofSecond = perms.filter((p) => p.agent_id === second);
    const timedOut = perms.filter((p) => p.decided_by === 'timeout');
    criteria.push({
      id: 'permissions',
      label: `Có permission_requests của ${second} và không câu hỏi nào hết giờ`,
      ok: ofSecond.length > 0 && timedOut.length === 0,
      detail: `${perms.length} permission request (${second}: ${ofSecond.length}), hết giờ: ${timedOut.length}${
        timedOut.length > 0 ? ` (${timedOut.map((p) => `${p.agent_id}: ${p.tool}`).join('; ')})` : ''
      }`,
    });
  }

  const runGit = (args: string[]): string | null => {
    if (!gitOrRepo) return null;
    if (typeof gitOrRepo === 'object') return gitOrRepo.git(args);
    try {
      return execFileSync('git', args, {
        cwd: gitOrRepo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch {
      return null;
    }
  };

  // 8. Main working tree unchanged
  {
    const status = runGit(['status', '--porcelain']);
    const lines = status === null ? [] : status.split(/\r?\n/).filter((l) => l.trim());
    criteria.push({
      id: 'git_clean',
      label: 'Git status sạch',
      ok: status !== null && lines.length === 0,
      detail:
        status === null
          ? 'Không đọc được git status của repo'
          : lines.length === 0
            ? 'Working tree sạch'
            : `Working tree có thay đổi:\n${lines.join('\n')}`,
    });
  }

  // 9. orchestra/* branches of the task kept
  {
    const out = runGit(['branch', '--list', 'orchestra/*']);
    const branches =
      out === null
        ? []
        : out
            .split(/\r?\n/)
            .map((b) => b.trim().replace(/^[*+]\s*/, ''))
            .filter(Boolean);
    const ofTask = taskId ? branches.filter((b) => b.includes(taskId)) : [];
    criteria.push({
      id: 'orchestra_branches',
      label: 'Nhánh orchestra/* của task được giữ lại',
      ok: ofTask.length > 0,
      detail:
        out === null
          ? 'Không liệt kê được nhánh'
          : ofTask.length > 0
            ? `Giữ ${ofTask.length} nhánh của task`
            : 'Không có nhánh orchestra/* nào của task',
      branches: ofTask,
    });
  }

  return { ok: criteria.every((c) => c.ok), taskId, criteria };
}
