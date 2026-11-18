// Decisions of the G2 driver (run-g2.mjs) that do not need an IDE, kept here so they can be unit-tested.
import path from 'node:path';

const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

/**
 * Did the core accept a Retry of subtask `key`? True when, after event `sinceSeq` (the last event seen before the
 * click), the subtask moved from failed/blocked to ready with the reason `user retry` (engine.retrySubtask).
 *
 * @param {Array<{ seq: number; type: string; payload_json: string }>} events rows of the `events` table
 * @param {string} key subtask key, e.g. "S1"
 * @param {number} sinceSeq
 */
export function retryAccepted(events, key, sinceSeq) {
  return events.some((e) => {
    if (e.seq <= sinceSeq || e.type !== 'subtask.state_changed') return false;
    const p = parse(e.payload_json);
    return (
      p?.key === key &&
      (p.from === 'failed' || p.from === 'blocked') &&
      p.to === 'ready' &&
      p.reason === 'user retry'
    );
  });
}

/**
 * What to do about a subtask that shows a Retry button (failed or blocked). Spec §2/§5.5: one retry per subtask;
 * if it fails again, stop and leave everything as it is.
 *
 * @param {Array<{ key: string; accepted: boolean }>} retried retries clicked so far
 * @param {string} key
 * @returns {{ action: 'retry' } | { action: 'stop'; reason: string }}
 */
export function retryStep(retried, key) {
  if (retried.some((r) => r.key === key && r.accepted)) {
    return { action: 'stop', reason: `subtask ${key} failed again after its one retry` };
  }
  return { action: 'retry' };
}

/**
 * How to clean up after a failed G2 run, which leaves the IDE, the core and the temp folders in place. The core
 * keeps driving the task after the driver stops, so it also says how to stop agents that are still using quota.
 *
 * @param {{ platform: string; idePid?: number; corePid?: number; tmpRoot: string; repoPath: string }} o
 */
export function cleanupInstructions(o) {
  const kill = (pid) => (o.platform === 'win32' ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`);
  // Paths follow the given platform, not the OS that runs this (tests build Windows text on Linux and back).
  const paths = o.platform === 'win32' ? path.win32 : path.posix;
  const killCore = o.corePid
    ? kill(o.corePid)
    : `no core.lock found; if an orchestra-core process is still running for ${o.repoPath}, kill it`;
  const lines = [
    'The IDE, the core and all files were left as they are.',
    'Note: the core keeps running the task after this stop, so agents of other subtasks may still be running and using quota.',
    `  Killing the core stops them: ${killCore}`,
    'To clean up afterwards:',
    `  IDE:  ${o.idePid ? kill(o.idePid) : 'close the IDE window'}`,
    `  core: ${o.corePid ? kill(o.corePid) : 'no core.lock found (core not running or not started)'}`,
    `  files: delete ${o.tmpRoot} (IDE profile, extensions, mock ORCHESTRA_HOME) and ${paths.dirname(o.repoPath)} (sample repo)`,
  ];
  return lines.join('\n');
}

const FULL_CLICK_MS = 10_000;
const SHORT_CLICK_MS = 5_000;

/**
 * A board click that never leaves a permission question waiting behind it (120 s auto-deny). With no question
 * pending the click gets the full 10 s. When one was pending it is answered first and the click gets a short first
 * try, because another question may pop up and block it again. If the click fails and a question is (now) pending,
 * that question is answered and the click is tried once more; otherwise the click error is thrown.
 *
 * @param {{ answerPermission: () => Promise<boolean>; rawClick: (selector: string, timeout: number) => Promise<void> }} deps
 * @param {string} selector
 */
export async function clickAnsweringPermissions(deps, selector) {
  const hadPermission = await deps.answerPermission();
  try {
    await deps.rawClick(selector, hadPermission ? SHORT_CLICK_MS : FULL_CLICK_MS);
  } catch (err) {
    if (!(await deps.answerPermission())) throw err;
    await deps.rawClick(selector, FULL_CLICK_MS);
  }
}

/**
 * Polls the core DB until the Retry of subtask `key` shows up as accepted (see `retryAccepted`), or `timeoutMs`
 * passes. A failed read (DB busy or briefly unreadable) is logged and counts as "not yet", never as an error.
 *
 * @param {{
 *   read: (sinceSeq: number) => Array<{ seq: number; type: string; payload_json: string }>;
 *   key: string; sinceSeq: number; timeoutMs: number;
 *   log: (msg: string) => void; sleep: (ms: number) => Promise<void>; now?: () => number; intervalMs?: number;
 * }} o
 * @returns {Promise<boolean>}
 */
export async function pollRetryAccepted(o) {
  return pollDb(o, (rows) => retryAccepted(rows, o.key, o.sinceSeq));
}

/** Polls `o.read(o.sinceSeq)` until `test(rows)` holds or `o.timeoutMs` passes; a failed read counts as "not yet". */
async function pollDb(o, test) {
  const now = o.now ?? Date.now;
  const until = now() + o.timeoutMs;
  for (;;) {
    try {
      if (test(o.read(o.sinceSeq))) return true;
    } catch (err) {
      o.log(`Reading the core DB failed (will poll again): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (now() >= until) return false;
    await o.sleep(o.intervalMs ?? 250);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Paused tasks (P2.17, user decision 2026-11-18): the driver may click Resume after a budget pause, at most twice
// per run, with the raised budget the board pre-fills. Any other pause, or a third budget pause, stops the run.
// ---------------------------------------------------------------------------------------------------------------

export const MAX_BUDGET_RESUMES = 2;

const BUDGET_METRICS = new Set(['usd', 'tokens', 'duration']);
const RESUMED_TO = new Set(['planning', 'running', 'integrating']);

/**
 * What a `task.state_changed` to `paused` says about the pause. A budget pause carries `metric`/`current`/`limit`
 * and the reason `budget_exceeded: <metric>`; the metric is taken from the reason when the payload lacks it.
 *
 * @param {string | Record<string, unknown>} payload payload_json of the event, or the parsed payload
 * @returns {{ budget: boolean; reason: string; metric?: string; current?: number; limit?: number }}
 */
export function parsePause(payload) {
  const p = typeof payload === 'string' ? parse(payload) : payload;
  if (!p || typeof p !== 'object') return { budget: false, reason: 'unknown' };
  const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'unknown';
  const fromReason = /^budget_exceeded:\s*(\w+)/.exec(reason)?.[1];
  const metric = BUDGET_METRICS.has(p.metric) ? p.metric : BUDGET_METRICS.has(fromReason) ? fromReason : undefined;
  if (!metric) return { budget: false, reason };
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const current = num(p.current);
  const limit = num(p.limit);
  return {
    budget: true,
    reason,
    metric,
    ...(current !== undefined ? { current } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/**
 * The pause the task is in according to the core DB: the last `task.state_changed` row when it went to `paused`
 * (with its seq), or null when the task has left it since (the board is just behind) or never paused.
 *
 * @param {Array<{ seq: number; type: string; payload_json: string }>} rows task.state_changed rows, oldest first
 */
export function pendingPause(rows) {
  const last = rows.filter((r) => r.type === 'task.state_changed').at(-1);
  if (!last || parse(last.payload_json)?.to !== 'paused') return null;
  return { seq: last.seq, ...parsePause(last.payload_json) };
}

/**
 * What to do about a paused task: resume a budget pause while fewer than MAX_BUDGET_RESUMES were resumed in this run;
 * stop on any other pause and on a third budget pause.
 *
 * @param {Array<{ metric: string; current?: number; limit?: number; newLimit: number }>} budgetResumes done so far
 * @param {{ budget: boolean; reason: string; metric?: string; current?: number; limit?: number }} pause
 * @returns {{ action: 'resume' } | { action: 'stop'; reason: string }}
 */
export function budgetResumeStep(budgetResumes, pause) {
  if (!pause.budget) {
    return { action: 'stop', reason: `the task paused (${pause.reason}); the driver resumes only budget pauses` };
  }
  if (budgetResumes.length >= MAX_BUDGET_RESUMES) {
    const n = budgetResumes.length + 1;
    return {
      action: 'stop',
      reason: `budget pause ${n} (${pause.metric} ${pause.current ?? '?'} of ${pause.limit ?? '?'}): the driver resumes at most ${MAX_BUDGET_RESUMES} budget pauses per run`,
    };
  }
  return { action: 'resume' };
}

/**
 * Did the core accept the Resume clicked after event `sinceSeq`? True once the task moved from `paused` to
 * planning/running/integrating.
 *
 * @param {Array<{ seq: number; type: string; payload_json: string }>} rows
 * @param {number} sinceSeq
 */
export function resumeAccepted(rows, sinceSeq) {
  return rows.some((e) => {
    if (e.seq <= sinceSeq || e.type !== 'task.state_changed') return false;
    const p = parse(e.payload_json);
    return p?.from === 'paused' && RESUMED_TO.has(p.to);
  });
}

/**
 * Polls the core DB until the Resume shows up as accepted (`resumeAccepted`), or `timeoutMs` passes.
 *
 * @param {{
 *   read: (sinceSeq: number) => Array<{ seq: number; type: string; payload_json: string }>;
 *   sinceSeq: number; timeoutMs: number;
 *   log: (msg: string) => void; sleep: (ms: number) => Promise<void>; now?: () => number; intervalMs?: number;
 * }} o
 * @returns {Promise<boolean>}
 */
export async function pollResumeAccepted(o) {
  return pollDb(o, (rows) => resumeAccepted(rows, o.sinceSeq));
}
