import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunKind } from '@orchestra/protocol';

/**
 * The single executable has no prompts directory next to it, so `scripts/build-sea.mjs` replaces this
 * identifier with the templates read by `readPromptTemplates`. It is undeclared in development and tests.
 */
declare const __ORCHESTRA_PROMPTS__: Record<string, string> | undefined;

/** Keeps the end of a failing command's output, where the error usually is. */
const MAX_FAILING_LOG_CHARS = 8000;

/** Reads every `<name>.md` of `dir` into a record keyed by `name`, with LF line endings. */
export function readPromptTemplates(dir: string): Record<string, string> {
  const templates: Record<string, string> = {};
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.md')) {
      templates[file.slice(0, -3)] = readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    }
  }
  return templates;
}

let diskTemplates: Record<string, string> | undefined;

function templates(): Record<string, string> {
  if (typeof __ORCHESTRA_PROMPTS__ !== 'undefined') return __ORCHESTRA_PROMPTS__;
  diskTemplates ??= readPromptTemplates(fileURLToPath(new URL('./prompts/', import.meta.url)));
  return diskTemplates;
}

export type PromptInput = {
  /** Output of the failing verify command; required for `integrate_fix`. */
  failingLog?: string;
};

function tail(log: string): string {
  const trimmed = log.trim();
  if (trimmed.length <= MAX_FAILING_LOG_CHARS) return trimmed;
  return `[... earlier output omitted ...]\n${trimmed.slice(-MAX_FAILING_LOG_CHARS)}`;
}

/** The short prompt sent to the agent for a run of `kind`; the details are in ORCHESTRA_TASK.md. */
export function buildPrompt(kind: RunKind, input: PromptInput = {}): string {
  const template = templates()[kind];
  if (template === undefined) throw new Error(`no prompt template for run kind ${kind}`);
  if (!template.includes('{{failingLog}}')) return template;
  const log = input.failingLog;
  if (log === undefined) throw new Error(`the ${kind} prompt needs the failing command log`);
  const body = tail(log);
  const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  // A replacer function: the log may contain `$&`-style sequences that a replacement string would expand.
  return template.replace('{{failingLog}}', () => `${fence}\n${body}\n${fence}`);
}

/**
 * The prompt of a fix run after a merge conflict (spec section 7): it replaces the `fix` prompt, which is about
 * review issues; the conflicted files are listed in ORCHESTRA_TASK.md.
 */
export const MERGE_CONFLICT_PROMPT = [
  'Read ORCHESTRA_TASK.md in the current directory. It holds the task, the plan, your subtask and the files that conflict with the integration branch.',
  '',
  'You are resolving merge conflicts: the integration branch is being merged into your branch in this worktree. Resolve every conflicted file listed under "Merge conflicts" so that both your subtask\'s work and the integration branch\'s changes are kept, remove every conflict marker, and run the relevant tests. Do not run git commands and do not commit: Orchestra concludes the merge when it commits your changes.',
  '',
  'When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).',
  '',
].join('\n');
