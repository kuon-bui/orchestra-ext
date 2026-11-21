import type {
  CoreEvent,
  ReviewRecord,
  RunKind,
  RunRecord,
  RunState,
  SubtaskRecord,
  TaskDetail,
  ToolCallStatus,
} from '@orchestra/protocol';

/** One line of a run's log on the task screen. */
export type ActivityItem = { seq: number; ts: number } & (
  | { kind: 'tool'; title: string; status: ToolCallStatus; paths?: string[] }
  | { kind: 'answer'; text: string }
  | { kind: 'thought'; text: string }
  | {
      kind: 'permission';
      tool: string;
      outcome?: 'allowed' | 'rejected';
      byClient?: string;
      requestId: string;
    }
  | { kind: 'model_changed'; from?: string; to: string; reason?: string }
  /** The agent's own to-do list (ACP `plan`); ACP sends the whole list each time, so a run keeps only the latest. */
  | { kind: 'agent_plan'; entries: { content: string; status: string }[] }
);

export type RunBlock = { run: RunRecord; items: ActivityItem[] };

export type TaskTimeline = {
  planning: RunBlock[];
  subtasks: { subtask: SubtaskRecord; runs: RunBlock[]; review?: ReviewRecord }[];
  integration: { runs: RunBlock[]; result?: Record<string, unknown> };
};

type ToolItem = Extract<ActivityItem, { kind: 'tool' }>;
type PermissionItem = Extract<ActivityItem, { kind: 'permission' }>;
type AgentPlanItem = Extract<ActivityItem, { kind: 'agent_plan' }>;

const TOOL_STATUSES: readonly string[] = ['pending', 'running', 'done', 'failed'];

const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;

/**
 * The task screen's log: the task's runs in blocks (planning, one per subtask, integration), each with what its agent
 * did. `detail` (task.get) gives the runs, subtasks and reviews; `events` (task.events plus the live ones, in seq
 * order) give the logs and everything newer than `detail`:
 * - a `run.started` of a run `detail` does not have adds it, `run.ended` ends it, `usage` sets its cost and tokens
 *   (agents report session totals), `run.model_changed` its model;
 * - consecutive text chunks of one channel are one message; every update of one tool call is one item, where the call
 *   first appeared, with the latest status;
 * - a permission joins the log of its run, its answer (`permission.resolved`) the item of its request;
 * - a `review.completed` that `detail` does not have yet becomes a review without a body (decision only);
 * - `integration.result` is the latest verify attempt; a failed one also gets the `logPath`/`exitCode` of the
 *   command that failed in it;
 * - an agent `plan` replaces the run's earlier one, and shows where it was last sent.
 * On an older core (`legacy`: it has no `task.events`, so `events` holds at most the live events since the screen
 * opened), or without any event, a run whose log has no answer gets its `finalText` as its first line. A run of a
 * subtask that `detail` does not list is left out.
 */
export function buildTaskTimeline(detail: TaskDetail, events: CoreEvent[], legacy = false): TaskTimeline {
  const runs = new Map<string, RunRecord>(detail.runs.map((r) => [r.id, { ...r }]));
  const logs = new Map<string, ActivityItem[]>();
  const logOf = (runId: string): ActivityItem[] => {
    let log = logs.get(runId);
    if (!log) logs.set(runId, (log = []));
    return log;
  };
  const tools = new Map<string, ToolItem>();
  const permissions = new Map<string, PermissionItem>();
  const reviews = [...detail.reviews];
  let attempt: Record<string, unknown> | undefined;
  const failedCommands = new Map<unknown, Record<string, unknown>>();

  const agentPlans = new Map<string, AgentPlanItem>();
  for (const e of events) {
    const p = asRecord(e.payload);
    const runId = e.runId;
    const at = { seq: e.seq, ts: e.ts };
    switch (e.type) {
      case 'run.started': {
        if (!runId) break;
        const known = runs.get(runId);
        if (known) {
          if (known.state === 'queued')
            runs.set(runId, { ...known, state: 'starting', startedAt: known.startedAt ?? e.ts });
          break;
        }
        const kind = text(p['kind']);
        const agentId = text(p['agentId']);
        // An older core's run.started has no kind: such a run cannot be placed.
        if (!kind || !agentId) break;
        const subtaskId = text(p['subtaskId']);
        const model = text(p['model']);
        runs.set(runId, {
          id: runId,
          taskId: detail.task.id,
          ...(subtaskId ? { subtaskId } : {}),
          kind: kind as RunKind,
          agentId,
          state: 'starting',
          ...(model ? { model } : {}),
          startedAt: e.ts,
        });
        break;
      }
      case 'run.ended': {
        const known = runId ? runs.get(runId) : undefined;
        const state = text(p['state']);
        const stopReason = text(p['stopReason']);
        if (known && state) {
          runs.set(known.id, {
            ...known,
            state: state as RunState,
            endedAt: e.ts,
            ...(stopReason ? { stopReason } : {}),
          });
        }
        break;
      }
      case 'run.output': {
        if (!runId) break;
        const channel = p['channel'];
        if (p['kind'] === 'message' && (channel === 'answer' || channel === 'thought')) {
          const chunk = typeof p['text'] === 'string' ? p['text'] : '';
          if (chunk === '') break;
          const log = logOf(runId);
          const last = log[log.length - 1];
          if (last && (last.kind === 'answer' || last.kind === 'thought') && last.kind === channel)
            last.text += chunk;
          else log.push({ ...at, kind: channel, text: chunk });
        } else if (p['kind'] === 'tool_call') {
          const id = text(p['id']);
          const status = TOOL_STATUSES.includes(String(p['status']))
            ? (p['status'] as ToolCallStatus)
            : 'pending';
          const title = text(p['title']);
          const paths = strings(p['paths']);
          const key = `${runId}\u0000${id ?? e.seq}`;
          const known = tools.get(key);
          if (known) {
            known.status = status;
            if (title) known.title = title;
            if (paths && paths.length > 0) known.paths = paths;
          } else {
            const item: ToolItem = {
              ...at,
              kind: 'tool',
              title: title ?? '',
              status,
              ...(paths?.length ? { paths } : {}),
            };
            tools.set(key, item);
            logOf(runId).push(item);
          }
        } else if (p['kind'] === 'plan') {
          const entries = (Array.isArray(p['entries']) ? p['entries'] : []).map((x) => {
            const entry = asRecord(x);
            return { content: text(entry['content']) ?? '', status: text(entry['status']) ?? 'pending' };
          });
          const log = logOf(runId);
          const previous = agentPlans.get(runId);
          if (previous) log.splice(log.indexOf(previous), 1);
          const item: AgentPlanItem = { ...at, kind: 'agent_plan', entries };
          agentPlans.set(runId, item);
          log.push(item);
        } else if (p['kind'] === 'usage') {
          const known = runs.get(runId);
          if (!known) break;
          const costUsd = num(p['costUsd']);
          const inputTokens = num(p['inputTokens']);
          const outputTokens = num(p['outputTokens']);
          runs.set(runId, {
            ...known,
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
          });
        }
        break;
      }
      case 'run.model_changed': {
        const to = text(p['to']);
        if (!runId || !to) break;
        const from = text(p['from']);
        const reason = text(p['reason']);
        logOf(runId).push({
          ...at,
          kind: 'model_changed',
          ...(from ? { from } : {}),
          to,
          ...(reason ? { reason } : {}),
        });
        const known = runs.get(runId);
        if (known) runs.set(runId, { ...known, model: to });
        break;
      }
      case 'permission.requested': {
        const requestId = text(p['requestId']) ?? text(p['id']);
        if (!runId || !requestId) break;
        const item: PermissionItem = { ...at, kind: 'permission', tool: text(p['tool']) ?? '', requestId };
        permissions.set(requestId, item);
        logOf(runId).push(item);
        break;
      }
      case 'permission.resolved': {
        const requestId = text(p['requestId']);
        if (!requestId) break;
        const outcome = p['decision'] === 'reject' ? 'rejected' : 'allowed';
        const byClient = text(p['clientName']) ?? text(p['clientKind']) ?? text(p['decidedBy']);
        const known = permissions.get(requestId);
        if (known) {
          known.outcome = outcome;
          if (byClient) known.byClient = byClient;
        } else if (runId) {
          // A policy decision: nobody was asked, so only its outcome was published. A verify command has no run.
          const item: PermissionItem = {
            ...at,
            kind: 'permission',
            tool: text(p['tool']) ?? '',
            requestId,
            outcome,
            ...(byClient ? { byClient } : {}),
          };
          permissions.set(requestId, item);
          logOf(runId).push(item);
        }
        break;
      }
      case 'review.completed': {
        const id = text(p['reviewId']);
        const subtaskId = text(p['subtaskId']);
        const verdict = text(p['verdict']) as ReviewRecord['verdict'] | undefined;
        if (!id || !subtaskId || !verdict || reviews.some((r) => r.id === id)) break;
        reviews.push({
          id,
          subtaskId,
          runId: runId ?? '',
          round: num(p['round']) ?? 0,
          verdict,
          body: { verdict, summary: '', issues: [], acceptanceCheck: [] },
        });
        break;
      }
      case 'integration.result': {
        if (p['scope'] === 'attempt') attempt = p;
        else if (p['scope'] === 'command' && p['ok'] === false) failedCommands.set(p['attempt'], p);
        break;
      }
      default:
        break;
    }
  }

  if (legacy || events.length === 0) {
    for (const r of detail.runs) {
      const log = logOf(r.id);
      if (r.finalText && !log.some((i) => i.kind === 'answer')) {
        log.unshift({ seq: 0, ts: r.endedAt ?? r.startedAt ?? 0, kind: 'answer', text: r.finalText });
      }
    }
  }

  // In the order they started; a run that has not started yet goes last.
  const ordered = [...runs.values()].sort(
    (a, b) => (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER),
  );
  const blocks = (keep: (r: RunRecord) => boolean): RunBlock[] =>
    ordered.filter(keep).map((run) => ({ run, items: logs.get(run.id) ?? [] }));

  let result: Record<string, unknown> | undefined;
  if (attempt) {
    const failed = attempt['ok'] === true ? undefined : failedCommands.get(attempt['attempt']);
    result = failed
      ? {
          ...attempt,
          ...(failed['logPath'] !== undefined ? { logPath: failed['logPath'] } : {}),
          ...(failed['exitCode'] !== undefined ? { exitCode: failed['exitCode'] } : {}),
          ...(failed['timedOut'] !== undefined ? { timedOut: failed['timedOut'] } : {}),
        }
      : attempt;
  }

  return {
    planning: blocks((r) => r.kind === 'plan'),
    subtasks: detail.subtasks.map((subtask) => {
      // The latest round; of two in one round, the one listed last.
      const review = reviews
        .filter((r) => r.subtaskId === subtask.id)
        .reduce<ReviewRecord | undefined>(
          (best, r) => (!best || r.round >= best.round ? r : best),
          undefined,
        );
      return {
        subtask,
        runs: blocks((r) => r.subtaskId === subtask.id && r.kind !== 'plan' && r.kind !== 'integrate_fix'),
        ...(review ? { review } : {}),
      };
    }),
    integration: { runs: blocks((r) => r.kind === 'integrate_fix'), ...(result ? { result } : {}) },
  };
}

/** Field-wise structural equality of the plain data a timeline holds (primitives, arrays, plain objects). */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
    );
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  const rb = b as Record<string, unknown>;
  return ka.every((k) => Object.hasOwn(rb, k) && same((a as Record<string, unknown>)[k], rb[k]));
}

/** `next`'s value, or `prev`'s object when it is structurally the same. */
const keep = <T>(prev: T | undefined, next: T): T => (prev !== undefined && same(prev, next) ? prev : next);

/** `next`'s array, or `prev` itself when both hold the very same objects in the same order. */
function keepList<T>(prev: readonly T[] | undefined, next: T[]): T[] {
  return prev && prev.length === next.length && next.every((x, i) => x === prev[i]) ? (prev as T[]) : next;
}

function reuseBlocks(prev: RunBlock[] | undefined, next: RunBlock[]): RunBlock[] {
  const byRun = new Map((prev ?? []).map((b) => [b.run.id, b]));
  return keepList(
    prev,
    next.map((b) => {
      const old = byRun.get(b.run.id);
      if (!old) return b;
      const items = keepList(
        old.items,
        b.items.map((item, i) => keep(old.items[i], item)),
      );
      const run = keep(old.run, b.run);
      return run === old.run && items === old.items ? old : { run, items };
    }),
  );
}

/**
 * `next` with every part that did not change since `prev` replaced by `prev`'s object, so a memoized view re-renders
 * only the runs that changed: run blocks (matched by run id), their items (by position), subtask entries (by subtask
 * id), reviews and the integration result. Returns `prev` itself when nothing changed.
 */
export function reuseTimeline(prev: TaskTimeline | null, next: TaskTimeline): TaskTimeline {
  if (!prev) return next;
  const oldSubtasks = new Map(prev.subtasks.map((s) => [s.subtask.id, s]));
  const subtasks = keepList(
    prev.subtasks,
    next.subtasks.map((entry) => {
      const old = oldSubtasks.get(entry.subtask.id);
      if (!old) return entry;
      const subtask = keep(old.subtask, entry.subtask);
      const runs = reuseBlocks(old.runs, entry.runs);
      const review = entry.review ? keep(old.review, entry.review) : undefined;
      return subtask === old.subtask && runs === old.runs && review === old.review
        ? old
        : { subtask, runs, ...(review ? { review } : {}) };
    }),
  );
  const planning = reuseBlocks(prev.planning, next.planning);
  const runs = reuseBlocks(prev.integration.runs, next.integration.runs);
  const result = next.integration.result ? keep(prev.integration.result, next.integration.result) : undefined;
  const integration =
    runs === prev.integration.runs && result === prev.integration.result
      ? prev.integration
      : { runs, ...(result ? { result } : {}) };
  return planning === prev.planning && subtasks === prev.subtasks && integration === prev.integration
    ? prev
    : { planning, subtasks, integration };
}

/** What the task has spent so far: the sum of its runs' latest cost and tokens. */
export function spentOf(timeline: TaskTimeline): { usd: number; tokens: number } {
  const all = [
    ...timeline.planning,
    ...timeline.subtasks.flatMap((s) => s.runs),
    ...timeline.integration.runs,
  ].map((b) => b.run);
  return {
    usd: all.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
    tokens: all.reduce((sum, r) => sum + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0),
  };
}
