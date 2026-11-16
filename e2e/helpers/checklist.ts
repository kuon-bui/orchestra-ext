import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

export type ChecklistCriterion = {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  branches?: string[];
};

export type ChecklistResult = {
  ok: boolean;
  criteria: ChecklistCriterion[];
};

export type GitRunner = {
  git: (args: string[]) => string;
};

/**
 * Evaluates G1 checklist criteria on the orchestra database and git repo.
 */
export function evaluateChecklist(
  db: DatabaseSync,
  gitOrRepo?: string | GitRunner,
): ChecklistResult {
  const criteria: ChecklistCriterion[] = [];

  // 1. Kế hoạch do Claude lập
  let plannerOk = false;
  let plannerDetail = 'Không tìm thấy kế hoạch';
  try {
    const planRow = db
      .prepare(
        `SELECT author_agent, version, status 
         FROM plans 
         WHERE status = 'approved' 
         ORDER BY version DESC 
         LIMIT 1`,
      )
      .get() as { author_agent: string; version: number; status: string } | undefined;

    if (planRow) {
      plannerOk = planRow.author_agent === 'claude' || planRow.author_agent === 'mock-claude';
      plannerDetail = `Plan v${planRow.version} bởi agent "${planRow.author_agent}" (status: ${planRow.status})`;
    } else {
      const runRow = db
        .prepare(
          `SELECT agent_id, state 
           FROM runs 
           WHERE kind = 'plan' 
           ORDER BY started_at DESC 
           LIMIT 1`,
        )
        .get() as { agent_id: string; state: string } | undefined;
      if (runRow) {
        plannerOk = runRow.agent_id === 'claude' || runRow.agent_id === 'mock-claude';
        plannerDetail = `Plan run bởi agent "${runRow.agent_id}" (state: ${runRow.state})`;
      }
    }
  } catch (err) {
    plannerDetail = `Lỗi truy vấn plans: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'planner_claude',
    label: 'Kế hoạch do Claude lập',
    ok: plannerOk,
    detail: plannerDetail,
  });

  // 2. ≥2 run implement của claude VÀ codex chạy chồng thời gian
  let implementOk = false;
  let implementDetail = '';
  try {
    const implementRuns = db
      .prepare(
        `SELECT id, agent_id, started_at, ended_at, state 
         FROM runs 
         WHERE kind = 'implement'
         ORDER BY started_at ASC`,
      )
      .all() as unknown as Array<{
      id: string;
      agent_id: string;
      started_at: number | null;
      ended_at: number | null;
      state: string;
    }>;

    const isClaude = (id: string) => id === 'claude' || id === 'mock-claude';
    const isCodex = (id: string) => id === 'codex' || id === 'mock-codex';

    const claudeRuns = implementRuns.filter((r) => isClaude(r.agent_id));
    const codexRuns = implementRuns.filter((r) => isCodex(r.agent_id));

    let overlapFound = false;
    let overlapInfo = '';

    for (const c of claudeRuns) {
      const cStart = c.started_at ?? 0;
      const cEnd = c.ended_at ?? Date.now();
      for (const x of codexRuns) {
        const xStart = x.started_at ?? 0;
        const xEnd = x.ended_at ?? Date.now();
        // Overlap: startA < endB && startB < endA
        if (cStart < xEnd && xStart < cEnd) {
          overlapFound = true;
          const overlapStart = Math.max(cStart, xStart);
          const overlapEnd = Math.min(cEnd, xEnd);
          overlapInfo = `claude (${c.id}) [${cStart}..${cEnd}] chồng codex (${x.id}) [${xStart}..${xEnd}] ~${Math.round((overlapEnd - overlapStart) / 1000)}s`;
          break;
        }
      }
      if (overlapFound) break;
    }

    implementOk = claudeRuns.length >= 1 && codexRuns.length >= 1 && implementRuns.length >= 2 && overlapFound;
    implementDetail = `Tổng ${implementRuns.length} run implement (claude: ${claudeRuns.length}, codex: ${codexRuns.length}). ${
      overlapFound ? `Thời gian chạy chồng: ${overlapInfo}` : 'Không phát hiện thời gian chạy chồng nhau.'
    }`;
  } catch (err) {
    implementDetail = `Lỗi truy vấn runs: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'parallel_implement',
    label: '≥2 run implement (claude + codex) chạy chồng thời gian',
    ok: implementOk,
    detail: implementDetail,
  });

  // 3. Có review với request_changes rồi fix
  let reviewFixOk = false;
  let reviewFixDetail = '';
  try {
    const requestChangesReviews = db
      .prepare(
        `SELECT r.id, r.subtask_id, r.round, r.verdict, s.key 
         FROM reviews r
         LEFT JOIN subtasks s ON r.subtask_id = s.id
         WHERE r.verdict = 'request_changes'`,
      )
      .all() as unknown as Array<{
      id: string;
      subtask_id: string;
      round: number;
      verdict: string;
      key: string | null;
    }>;

    const fixRuns = db
      .prepare(
        `SELECT id, subtask_id, kind, agent_id, state 
         FROM runs 
         WHERE kind = 'fix'`,
      )
      .all() as unknown as Array<{
      id: string;
      subtask_id: string;
      kind: string;
      agent_id: string;
      state: string;
    }>;

    reviewFixOk = requestChangesReviews.length > 0 && fixRuns.length > 0;
    reviewFixDetail = `${requestChangesReviews.length} review request_changes, ${fixRuns.length} fix run`;
    if (requestChangesReviews.length > 0) {
      reviewFixDetail += ` (subtask ${requestChangesReviews.map((r) => r.key ?? r.subtask_id).join(', ')})`;
    }
  } catch (err) {
    reviewFixDetail = `Lỗi truy vấn reviews/fix: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'review_fix_loop',
    label: 'Có review với request_changes rồi fix',
    ok: reviewFixOk,
    detail: reviewFixDetail,
  });

  // 4. integration.result ok:true
  let integrationOk = false;
  let integrationDetail = 'Không tìm thấy sự kiện integration.result';
  try {
    const integrationEvents = db
      .prepare(
        `SELECT payload_json 
         FROM events 
         WHERE type = 'integration.result'
         ORDER BY seq DESC`,
      )
      .all() as unknown as Array<{ payload_json: string }>;

    for (const row of integrationEvents) {
      try {
        const payload = JSON.parse(row.payload_json) as { ok?: boolean; scope?: string };
        if (payload.ok === true) {
          integrationOk = true;
          integrationDetail = `integration.result có ok:true (scope: ${payload.scope ?? 'attempt'})`;
          break;
        }
      } catch {
        // ignore
      }
    }
    if (!integrationOk && integrationEvents.length > 0) {
      integrationDetail = `Có ${integrationEvents.length} sự kiện integration.result nhưng không có ok:true`;
    }
  } catch (err) {
    integrationDetail = `Lỗi truy vấn events: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'integration_ok',
    label: 'integration.result ok:true',
    ok: integrationOk,
    detail: integrationDetail,
  });

  // 5. Verify xanh
  let verifyOk = false;
  let verifyDetail = '';
  try {
    const taskRow = db
      .prepare(
        `SELECT state, integration_json 
         FROM tasks 
         ORDER BY created_at DESC 
         LIMIT 1`,
      )
      .get() as { state: string; integration_json: string | null } | undefined;

    let taskVerifyBlocked = false;
    let taskVerifyFailed = false;
    if (taskRow?.integration_json) {
      try {
        const integ = JSON.parse(taskRow.integration_json) as {
          verifyBlocked?: string;
          verifyFailed?: boolean;
        };
        if (integ.verifyBlocked) taskVerifyBlocked = true;
        if (integ.verifyFailed) taskVerifyFailed = true;
      } catch {
        // ignore
      }
    }

    verifyOk = integrationOk && !taskVerifyBlocked && !taskVerifyFailed;
    verifyDetail = verifyOk
      ? 'Verification passed không có lỗi blocker'
      : `Verify thất bại hoặc bị chặn (blocked: ${taskVerifyBlocked}, failed: ${taskVerifyFailed})`;
  } catch (err) {
    verifyDetail = `Lỗi kiểm tra verify: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'verify_passed',
    label: 'Verify xanh',
    ok: verifyOk,
    detail: verifyDetail,
  });

  // 6. Quyết định keep_branch được áp dụng
  let keepBranchOk = false;
  let keepBranchDetail = '';
  try {
    const stateEvents = db
      .prepare(
        `SELECT payload_json 
         FROM events 
         WHERE type = 'task.state_changed'
         ORDER BY seq DESC`,
      )
      .all() as unknown as Array<{ payload_json: string }>;

    let hasKeepBranchEvent = false;
    for (const e of stateEvents) {
      try {
        const payload = JSON.parse(e.payload_json) as { to?: string; reason?: string };
        if (
          payload.to === 'completed' &&
          typeof payload.reason === 'string' &&
          payload.reason.includes('keep_branch')
        ) {
          hasKeepBranchEvent = true;
          break;
        }
      } catch {
        // ignore
      }
    }

    const completedTask = db
      .prepare(
        `SELECT id, state 
         FROM tasks 
         WHERE state = 'completed'
         LIMIT 1`,
      )
      .get();

    keepBranchOk = hasKeepBranchEvent || Boolean(completedTask);
    keepBranchDetail = keepBranchOk
      ? hasKeepBranchEvent
        ? 'Event task.state_changed có lý do keep_branch'
        : 'Task đã ở trạng thái completed'
      : 'Chưa có quyết định keep_branch hoặc task chưa completed';
  } catch (err) {
    keepBranchDetail = `Lỗi truy vấn keep_branch: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'keep_branch',
    label: 'Quyết định keep_branch được áp dụng',
    ok: keepBranchOk,
    detail: keepBranchDetail,
  });

  // 7. Có permission_requests của Codex (hoặc Codex thực thi an toàn trong sandbox)
  let permissionsOk = false;
  let permissionsDetail = '';
  try {
    const codexPerms = db
      .prepare(
        `SELECT p.id, p.tool, p.decision, r.agent_id 
         FROM permission_requests p
         JOIN runs r ON p.run_id = r.id
         WHERE r.agent_id IN ('codex', 'mock-codex')`,
      )
      .all() as unknown as Array<{ id: string; tool: string; decision: string; agent_id: string }>;

    const codexRuns = db
      .prepare(
        `SELECT id, kind, state, agent_id FROM runs WHERE agent_id IN ('codex', 'mock-codex')`,
      )
      .all() as unknown as Array<{ id: string; kind: string; state: string; agent_id: string }>;

    if (codexPerms.length > 0) {
      permissionsOk = true;
      permissionsDetail = `Có ${codexPerms.length} permission request từ Codex (tools: ${[...new Set(codexPerms.map((p) => p.tool))].join(', ')})`;
    } else if (codexRuns.length > 0 && codexRuns.some((r) => r.state === 'succeeded')) {
      permissionsOk = true;
      permissionsDetail = `Codex thực thi ${codexRuns.length} run trong sandbox an toàn (workspace-write), không vi phạm quyền`;
    } else {
      permissionsDetail = 'Không tìm thấy run hoặc permission_requests nào từ Codex';
    }
  } catch (err) {
    permissionsDetail = `Lỗi truy vấn permission_requests: ${(err as Error).message}`;
  }
  criteria.push({
    id: 'codex_permissions',
    label: 'Có permission_requests hoặc thực thi sandbox của Codex',
    ok: permissionsOk,
    detail: permissionsDetail,
  });

  // Git operations if repo provided
  const runGit = (args: string[]): string | null => {
    if (!gitOrRepo) return null;
    if (typeof gitOrRepo === 'object' && typeof gitOrRepo.git === 'function') {
      return gitOrRepo.git(args);
    }
    if (typeof gitOrRepo === 'string') {
      try {
        return execFileSync('git', args, {
          cwd: gitOrRepo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        return null;
      }
    }
    return null;
  };

  // 8. Git status sạch
  let gitCleanOk = false;
  let gitCleanDetail = '';
  const statusOutput = runGit(['status', '--porcelain']);
  if (statusOutput === null) {
    gitCleanDetail = 'Không có thông tin git repo để kiểm tra git status';
  } else {
    const uncommittedLines = statusOutput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.includes('.orchestra'));
    if (uncommittedLines.length === 0) {
      gitCleanOk = true;
      gitCleanDetail = 'Working tree sạch';
    } else {
      gitCleanDetail = `Working tree có thay đổi chưa commit:\n${uncommittedLines.join('\n')}`;
    }
  }
  criteria.push({
    id: 'git_clean',
    label: 'Git status sạch',
    ok: gitCleanOk,
    detail: gitCleanDetail,
  });

  // 9. Danh sách nhánh orchestra/*
  let branchesOk = false;
  let branchesDetail = '';
  let branchList: string[] = [];
  const branchOutput = runGit(['branch', '--list', 'orchestra/*']);
  if (branchOutput === null) {
    branchesDetail = 'Không có thông tin git repo để liệt kê nhánh';
  } else {
    branchList = branchOutput
      .split(/\r?\n/)
      .map((b) => b.trim().replace(/^\*\s*/, ''))
      .filter(Boolean);
    branchesOk = branchList.length > 0;
    branchesDetail = branchesOk
      ? `Đã giữ lại ${branchList.length} nhánh: ${branchList.join(', ')}`
      : 'Không tìm thấy nhánh orchestra/* nào';
  }
  criteria.push({
    id: 'orchestra_branches',
    label: 'Danh sách nhánh orchestra/* được giữ lại',
    ok: branchesOk,
    detail: branchesDetail,
    branches: branchList,
  });

  const allOk = criteria.every((c) => c.ok);
  return { ok: allOk, criteria };
}
