import type {
  AgentConfigV1,
  AgentEvent,
  CoreEvent,
  DiffEntry,
  ModelPins,
  PlanV1,
  ReviewDecision,
  TaskDetail,
} from '@orchestra/protocol';
import { targetTier } from '../orchestrator/model-selector.ts';

const MAX_TEXT = 300;

/** One printable line: control characters (terminal escapes) are replaced, whitespace collapsed. */
export function singleLine(text: string, max = MAX_TEXT): string {
  const clean = text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function renderAgentEvent(event: AgentEvent): string | undefined {
  switch (event.kind) {
    case 'message':
      return `${event.channel === 'thought' ? 'thought' : 'agent'}: ${singleLine(event.text)}`;
    case 'tool_call':
      return `tool [${event.status}] ${singleLine(event.title)}`;
    case 'file_edit':
      return `edit ${singleLine(event.path)}`;
    case 'terminal': {
      const exit = event.exitCode === undefined ? '' : ` (exit ${event.exitCode})`;
      return `terminal $ ${singleLine(event.command)}${exit}`;
    }
    case 'plan':
      return `plan: ${event.entries.map((e) => `[${e.status}] ${singleLine(e.content, 80)}`).join('; ')}`;
    case 'usage': {
      const parts = [
        event.inputTokens === undefined ? undefined : `in=${event.inputTokens}`,
        event.outputTokens === undefined ? undefined : `out=${event.outputTokens}`,
        event.costUsd === undefined ? undefined : `cost=$${event.costUsd}`,
      ].filter((p) => p !== undefined);
      return `usage: ${parts.join(' ')}`;
    }
    case 'done':
      return `done: ${event.stopReason}`;
    case 'permission_request':
      return undefined;
  }
}

/** Human-readable line for a core event, or undefined when it is not worth printing. */
export function renderCoreEvent(event: CoreEvent): string | undefined {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case 'task.created':
      return event.taskId ? `task created ${event.taskId}` : 'task created';
    case 'task.state_changed': {
      const reason = payload.reason === undefined ? '' : ` (${singleLine(String(payload.reason), 120)})`;
      return `task ${String(payload.from)} -> ${String(payload.to)}${reason}`;
    }
    case 'plan.proposed':
      return `plan proposed v${String(payload.version ?? '?')}`;
    case 'plan.approved':
      return `plan approved v${String(payload.version ?? '?')}`;
    case 'subtask.state_changed': {
      const key = payload.key === undefined ? String(payload.subtaskId ?? '') : String(payload.key);
      const reason = payload.reason === undefined ? '' : ` (${singleLine(String(payload.reason), 80)})`;
      return `subtask ${singleLine(key, 40)}: ${String(payload.from)} -> ${String(payload.to)}${reason}`;
    }
    case 'run.started': {
      if (!payload.kind) {
        return `run started (agent ${String(payload.agentId)}, mode ${String(payload.mode)})`;
      }
      const kind = String(payload.kind);
      const keyPart = payload.key ? ` ${String(payload.key)}` : '';
      const agent = String(payload.agentId);
      const model = payload.model ? String(payload.model) : 'default';
      const source = payload.modelSource ? String(payload.modelSource) : 'default';
      const oldModel = (payload.oldModel as string | undefined) ?? (payload.fallbackFrom as string | undefined);
      const fallback = oldModel ? ` · switched from ${oldModel}` : '';
      return `run ${kind}${keyPart} · ${agent} · ${model} (${source})${fallback}`;
    }
    case 'run.model_changed': {
      const kind = payload.kind ? String(payload.kind) : 'run';
      const keyPart = payload.key ? ` ${String(payload.key)}` : '';
      const from = String(payload.from ?? 'default');
      const to = String(payload.to);
      const reason = payload.reason ? String(payload.reason) : 'agent';
      return `run ${kind}${keyPart} · model changed ${from} → ${to} (by ${reason})`;
    }
    case 'run.output':
      return renderAgentEvent(event.payload as AgentEvent);
    case 'run.ended': {
      const error = payload.error as { kind?: string; message?: string } | undefined;
      const why = error ? ` - ${error.kind}: ${singleLine(String(error.message))}` : '';
      return `run ended: ${String(payload.state)}${why}`;
    }
    case 'permission.requested': {
      const tool = singleLine(String(payload.tool ?? 'tool'), 80);
      const detail = singleLine(JSON.stringify(payload.detail ?? null), 200);
      return `permission requested: ${tool} ${detail}`;
    }
    case 'permission.resolved': {
      const reason = payload.reason === undefined ? '' : `, ${String(payload.reason)}`;
      return `permission ${String(payload.tool)}: ${String(payload.decision)} (by ${String(payload.decidedBy)}${reason})`;
    }
    case 'review.completed': {
      const verdict = String(payload.verdict ?? '?');
      const key = payload.key === undefined ? '' : ` ${String(payload.key)}`;
      return `review${key}: ${verdict}`;
    }
    case 'integration.result': {
      const ok = payload.ok === true || payload.passed === true;
      return `integration ${ok ? 'passed' : 'failed'}`;
    }
    case 'budget.warning':
      return `budget warning: ${singleLine(JSON.stringify(payload), 200)}`;
    case 'budget.exceeded':
      return `budget exceeded: ${singleLine(JSON.stringify(payload), 200)}`;
    default:
      return undefined;
  }
}

/** Pure event → lines (empty when nothing worth printing). */
export function renderEvent(event: CoreEvent): string[] {
  const line = renderCoreEvent(event);
  return line === undefined ? [] : [line];
}

export type PlanRenderOptions = {
  pins?: ModelPins;
  agent?: Pick<AgentConfigV1, 'model' | 'modelTiers' | 'modelByKind'>;
  agents?: (id: string) => Pick<AgentConfigV1, 'model' | 'modelTiers' | 'modelByKind'> | undefined;
};

/** Compact plan table for approve/edit prompts. */
export function renderPlanTable(plan: PlanV1, options?: PlanRenderOptions): string[] {
  const lines = [
    `plan: ${singleLine(plan.summary, 200)}`,
    'key  title                         complexity  tier      model                deps',
  ];
  for (const s of plan.subtasks) {
    const deps = s.dependsOn.length === 0 ? '-' : s.dependsOn.join(',');
    const title = singleLine(s.title, 28).padEnd(28);
    const complexity = (s.complexity ?? 'medium').padEnd(10);

    const agent =
      options?.agent ??
      (s.preferredAgent && options?.agents ? options.agents(s.preferredAgent) : undefined);
    const hasTiers = agent?.modelTiers && Object.keys(agent.modelTiers).length > 0;
    const tier = (hasTiers ? targetTier('implement', s.complexity, false) : '—').padEnd(8);

    let modelStr: string;
    if (options?.pins?.implement?.model) {
      modelStr = `${options.pins.implement.model} (task)`;
    } else if (s.preferredModel) {
      modelStr = `${s.preferredModel} (preferred)`;
    } else if (agent?.modelByKind?.implement) {
      modelStr = `${agent.modelByKind.implement} (configured)`;
    } else if (hasTiers) {
      modelStr = `auto (${targetTier('implement', s.complexity, false)})`;
    } else if (agent?.model) {
      modelStr = `${agent.model} (default)`;
    } else {
      modelStr = '—';
    }

    lines.push(
      `${s.key.padEnd(4)} ${title}  ${complexity}  ${tier}  ${modelStr.padEnd(20)} ${deps}`,
    );
  }
  if (plan.verify && plan.verify.length > 0) {
    lines.push(`verify: ${plan.verify.map((c) => singleLine(c, 60)).join('; ')}`);
  }
  return lines;
}

/** Diff list as short path status lines. */
export function renderDiffStat(entries: DiffEntry[]): string[] {
  if (entries.length === 0) return ['diff: (no changes)'];
  return [
    `diff: ${entries.length} file(s)`,
    ...entries.map((e) => `  ${e.status.padEnd(9)} ${singleLine(e.path, 200)}`),
  ];
}

/** Subtask + review summary for the final user-review prompt. */
export function renderReviewSummary(detail: TaskDetail): string[] {
  const lines: string[] = ['subtasks:'];
  for (const s of detail.subtasks) {
    lines.push(`  ${s.key} [${s.state}] ${singleLine(s.title, 80)}`);
  }
  if (detail.reviews.length > 0) {
    lines.push('reviews:');
    for (const r of detail.reviews) {
      const sub = detail.subtasks.find((s) => s.id === r.subtaskId);
      const key = sub?.key ?? r.subtaskId;
      lines.push(`  ${key} round ${r.round}: ${r.verdict} — ${singleLine(r.body.summary, 100)}`);
    }
  }
  if (detail.task.integration) {
    const i = detail.task.integration;
    if (i.verifyFailed) lines.push('integration: verify failed');
    if (i.verifyBlocked) lines.push(`integration: verify blocked (${i.verifyBlocked})`);
  }
  return lines;
}

export function formatDecisionPrompt(defaultDecision: ReviewDecision = 'keep_branch'): string {
  return `decision [keep_branch/merge/request_changes/reject] (default ${defaultDecision}): `;
}
