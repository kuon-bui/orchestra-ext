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
 * How to clean up after a failed G2 run, which leaves the IDE, the core and the temp folders in place.
 *
 * @param {{ platform: string; idePid?: number; corePid?: number; tmpRoot: string; repoPath: string }} o
 */
export function cleanupInstructions(o) {
  const kill = (pid) => (o.platform === 'win32' ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`);
  const lines = [
    'The IDE, the core and all files were left as they are. To clean up afterwards:',
    `  IDE:  ${o.idePid ? kill(o.idePid) : 'close the IDE window'}`,
    `  core: ${o.corePid ? kill(o.corePid) : 'no core.lock found (core not running or not started)'}`,
    `  files: delete ${o.tmpRoot} (IDE profile, extensions, mock ORCHESTRA_HOME) and ${path.dirname(o.repoPath)} (sample repo)`,
  ];
  return lines.join('\n');
}
