import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ScenarioError } from './scenario.ts';

export type TaskFrontMatter = {
  kind: string;
  taskId: string;
  subtaskKey?: string;
  round?: number;
};

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/** Reads `kind` / `taskId` / `subtaskKey` / `round` from ORCHESTRA_TASK.md in `cwd`. */
export function readTaskFrontMatter(cwd: string): TaskFrontMatter {
  let text: string;
  try {
    text = readFileSync(path.join(cwd, 'ORCHESTRA_TASK.md'), 'utf8');
  } catch (e) {
    throw new ScenarioError(`cannot read ORCHESTRA_TASK.md in ${cwd}: ${(e as Error).message}`);
  }
  const match = FRONT_MATTER.exec(text);
  if (!match?.[1]) throw new ScenarioError(`ORCHESTRA_TASK.md in ${cwd} has no YAML front-matter`);
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (m?.[1] !== undefined) fields[m[1]] = m[2] ?? '';
  }
  const kind = fields.kind;
  const taskId = fields.taskId;
  if (!kind || !taskId) {
    throw new ScenarioError(`ORCHESTRA_TASK.md front-matter missing kind or taskId in ${cwd}`);
  }
  const out: TaskFrontMatter = { kind, taskId };
  if (fields.subtaskKey) out.subtaskKey = fields.subtaskKey;
  if (fields.round !== undefined && fields.round !== '') {
    const n = Number(fields.round);
    if (!Number.isFinite(n)) throw new ScenarioError(`invalid round in ORCHESTRA_TASK.md: ${fields.round}`);
    out.round = n;
  }
  return out;
}

/**
 * Picks a scenario JSON under `scenarioDir` from front-matter in `cwd`.
 * Preference (first existing wins):
 *   kind-subtaskKey-rN.json → kind-subtaskKey.json → kind-rN.json → kind.json
 * SubtaskKey omitted for plan (and similar) runs.
 */
export function resolveScenarioFile(scenarioDir: string, cwd: string): string {
  const taskFile = path.join(cwd, 'ORCHESTRA_TASK.md');
  if (!existsSync(taskFile)) {
    for (const name of ['models.json', 'plan.json', 'implement.json', 'review.json']) {
      const full = path.join(scenarioDir, name);
      if (existsSync(full)) return full;
    }
    throw new ScenarioError(`cannot read ORCHESTRA_TASK.md in ${cwd} and no fallback found in ${scenarioDir}`);
  }
  const fm = readTaskFrontMatter(cwd);
  const candidates: string[] = [];
  const roundSuffix = fm.round !== undefined ? `-r${fm.round}` : undefined;
  if (fm.subtaskKey) {
    if (roundSuffix) candidates.push(`${fm.kind}-${fm.subtaskKey}${roundSuffix}.json`);
    candidates.push(`${fm.kind}-${fm.subtaskKey}.json`);
  }
  if (roundSuffix) candidates.push(`${fm.kind}${roundSuffix}.json`);
  candidates.push(`${fm.kind}.json`);

  for (const name of candidates) {
    const full = path.join(scenarioDir, name);
    if (existsSync(full)) return full;
  }
  throw new ScenarioError(
    `no scenario for kind=${fm.kind}` +
      (fm.subtaskKey ? ` subtaskKey=${fm.subtaskKey}` : '') +
      (fm.round !== undefined ? ` round=${fm.round}` : '') +
      ` in ${scenarioDir} (tried ${candidates.join(', ')})`,
  );
}
