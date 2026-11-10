import type { AgentInfo, DiffEntry, PlanForecast, PlanV1, ReviewRecord, TaskDetail } from '@orchestra/protocol';

export function formatHhMm(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatStatusSummary(detail: TaskDetail): string {
  const { task, subtasks, runs } = detail;
  const runningRuns = runs.filter((r) => r.state === 'running');
  const totalCost = runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

  const lines: string[] = [
    `Task: ${task.id} (${task.title})`,
    `State: ${task.state} | Mode: ${task.mode} | Branch: ${task.integrationBranch ?? 'none'}`,
  ];

  if (subtasks.length > 0) {
    lines.push('Subtasks:');
    for (const s of subtasks) {
      const agentPart = s.assignedAgent ? ` (${s.assignedAgent})` : '';
      lines.push(`  - ${s.key}: [${s.state}]${agentPart} ${s.title}`);
    }
  } else {
    lines.push('Subtasks: (none)');
  }

  lines.push(`Active runs: ${runningRuns.length}`);
  if (runningRuns.length > 0) {
    for (const r of runningRuns) {
      const modelPart = r.model ? ` (model: ${r.model})` : '';
      lines.push(`  - [${r.kind}] agent: ${r.agentId}${modelPart}${r.subtaskId ? ` (subtask: ${r.subtaskId})` : ''}`);
    }
  }

  lines.push(`Total cost so far: $${totalCost.toFixed(2)}`);
  return lines.join('\n');
}

export function formatPlanSummary(
  version: number,
  plan: PlanV1,
  forecast?: readonly PlanForecast[],
): string {
  const lines: string[] = [
    `Plan version ${version}:`,
    `Summary: ${plan.summary}`,
    'Subtasks:',
  ];

  for (const s of plan.subtasks) {
    const deps = s.dependsOn && s.dependsOn.length > 0 ? ` (depends on: ${s.dependsOn.join(', ')})` : '';
    const paths = s.paths && s.paths.length > 0 ? ` [paths: ${s.paths.join(', ')}]` : '';
    const fc = forecast?.find((f) => f.key === s.key);
    const complexity = fc?.complexity ?? s.complexity ?? 'medium';
    const tier = fc ? (fc.tier ?? '—') : '—';
    let modelStr: string;
    if (fc?.model) {
      modelStr = `${fc.model} (${fc.modelSource ?? 'default'})`;
    } else if (fc?.modelSource === 'auto') {
      modelStr = `auto (${fc.tier ?? '—'})`;
    } else {
      modelStr = '—';
    }
    lines.push(`  - ${s.key}: ${s.title}${deps}${paths}`);
    lines.push(`    complexity: ${complexity} | tier: ${tier} | model: ${modelStr}`);
    if (s.acceptance && s.acceptance.length > 0) {
      lines.push(`    Acceptance: ${s.acceptance.join('; ')}`);
    }
  }

  return lines.join('\n');
}

export function formatAgentsSummary(agents: AgentInfo[]): string {
  if (agents.length === 0) return 'No agents configured.';
  const lines: string[] = ['Agents:'];
  for (const a of agents) {
    const roles = a.roles.join(',');
    const h = a.health;
    lines.push(`- ${a.id} (${a.transport}) [roles: ${roles}] ready: ${h.ready}`);
    if (a.models && a.models.length > 0) {
      for (const m of a.models) {
        const tier = m.tier ?? '—';
        const cooldown =
          m.cooldownUntil !== undefined ? ` (cooldown until ${formatHhMm(m.cooldownUntil)})` : '';
        lines.push(`    ${m.id} [${tier}] ${m.provider}${cooldown}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatReviewSummary(subtaskId: string, review?: ReviewRecord): string {
  if (!review) {
    return `No review found for subtask ${subtaskId}.`;
  }

  const lines: string[] = [
    `Review for subtask ${subtaskId} (round ${review.round}):`,
    `Verdict: ${review.verdict}`,
  ];

  if (review.body.summary) {
    lines.push(`Summary: ${review.body.summary}`);
  }

  if (review.body.issues && review.body.issues.length > 0) {
    lines.push('Issues:');
    for (const issue of review.body.issues) {
      const loc = issue.path ? ` (${issue.path}${issue.line ? `:${issue.line}` : ''})` : '';
      lines.push(`  - [${issue.severity}] ${issue.message}${loc}`);
    }
  }

  return lines.join('\n');
}

export function formatResultSummary(taskId: string, detail: TaskDetail, diffs: DiffEntry[]): string {
  const lines: string[] = [
    `Results for task ${taskId}:`,
    `Task state: ${detail.task.state}`,
    `Changed files (${diffs.length}):`,
  ];

  if (diffs.length === 0) {
    lines.push('  (no changed files)');
  } else {
    for (const d of diffs) {
      lines.push(`  - ${d.path} [${d.status}]`);
    }
  }

  if (detail.task.integration) {
    const status = detail.task.integration.verifyFailed
      ? 'verify_failed'
      : detail.task.integration.verifyBlocked
        ? `verify_blocked (${detail.task.integration.verifyBlocked})`
        : 'inconclusive';
    lines.push(`Integration: ${status}`);
  }

  const fixRuns = detail.runs.filter((r) => r.kind === 'integrate_fix');
  if (fixRuns.length > 0) {
    lines.push('Integration fix runs:');
    for (const r of fixRuns) {
      lines.push(`  - [${r.kind}] ${r.state}${r.finalText ? `: ${r.finalText}` : ''}`);
    }
  }

  lines.push('Subtask outcomes:');
  for (const s of detail.subtasks) {
    lines.push(`  - ${s.key}: ${s.state} - ${s.title}`);
  }

  return lines.join('\n');
}
