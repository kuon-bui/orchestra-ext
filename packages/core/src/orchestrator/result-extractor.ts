import { closeSync, fstatSync, lstatSync, openSync, readSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  validatePlan,
  validateReport,
  validateReview,
  type PlanV1,
  type ReportV1,
  type ReviewV1,
  type RunKind,
  type ValidationResult,
} from '@orchestra/protocol';
import { ensureInside } from '../util/path-guard.ts';

export const RESULT_FILE = 'ORCHESTRA_RESULT.json';

export type ResultSchemaId = 'plan.v1' | 'report.v1' | 'review.v1';

type ResultTypes = { 'plan.v1': PlanV1; 'report.v1': ReportV1; 'review.v1': ReviewV1 };

const VALIDATORS: { [S in ResultSchemaId]: (input: unknown) => ValidationResult<ResultTypes[S]> } = {
  'plan.v1': validatePlan,
  'report.v1': validateReport,
  'review.v1': validateReview,
};

export function resultSchemaFor(kind: RunKind): ResultSchemaId {
  switch (kind) {
    case 'plan':
      return 'plan.v1';
    case 'review':
      return 'review.v1';
    default:
      return 'report.v1';
  }
}

export type ExtractedResult<S extends ResultSchemaId> =
  | { ok: true; value: ResultTypes[S]; source: 'file' | 'text' }
  | { ok: false; errors: string[]; raw: string; source: 'file' | 'text' | 'none' };

const MAX_FILE_BYTES = 1024 * 1024;
/** Only the end of the reply is searched; a result is the last thing the agent says. */
const MAX_TEXT_CHARS = 256 * 1024;
/** A result is followed by at most a stray brace or two; this many closing braces are tried. */
const MAX_CLOSING_BRACES = 16;
/** Characters scanned per closing brace while looking for its opening one; bounds the adversarial case. */
const MAX_SCAN_CHARS_PER_BRACE = 4_000_000;
const FENCE = /```json[^\S\r\n]*\r?\n([\s\S]*?)```/gi;

type FileRead = { found: false } | { found: true; text: string } | { found: true; error: string };

/** Deletes the result file so a retry starts clean. Best effort: a directory or a busy file may stay. */
function discard(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    /* the read result stands; a stale file is overwritten by the retry */
  }
}

function readFileCapped(file: string): FileRead {
  const fd = openSync(file, 'r');
  try {
    if (fstatSync(fd).size > MAX_FILE_BYTES) {
      return { found: true, error: `${RESULT_FILE} is larger than ${MAX_FILE_BYTES} bytes` };
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES);
    const length = readSync(fd, buffer, 0, MAX_FILE_BYTES, 0);
    return { found: true, text: buffer.subarray(0, length).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function readResultFile(worktree: string): FileRead {
  const file = path.join(worktree, RESULT_FILE);
  let isFile: boolean;
  try {
    isFile = lstatSync(file).isFile();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { found: false };
    return { found: true, error: `${RESULT_FILE} could not be read: ${(e as Error).message}` };
  }
  try {
    if (!isFile)
      return { found: true, error: `${RESULT_FILE} is not a regular file (links are not followed)` };
    return readFileCapped(ensureInside(worktree, file));
  } catch (e) {
    return { found: true, error: `${RESULT_FILE} could not be read: ${(e as Error).message}` };
  } finally {
    discard(file);
  }
}

function parses(text: string): boolean {
  try {
    return typeof JSON.parse(text) === 'object';
  } catch {
    return false;
  }
}

/**
 * Whether the object that starts at `start` is balanced exactly at `end` (honouring JSON strings), and how
 * many characters that took to find out. Never reads past `end`.
 */
function balancesAt(text: string, start: number, end: number): { matches: boolean; scanned: number } {
  let depth = 0;
  let inString = false;
  for (let i = start; i <= end; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return { matches: i === end, scanned: i - start + 1 };
  }
  return { matches: false, scanned: end - start + 1 };
}

/**
 * The strictly last balanced top-level object: the one that ends at the last `}` that closes any object.
 * Found by scanning backwards from the end, so what precedes it (code snippets, drafts) cannot hide it.
 * Only the last few `}` are tried (a stray one after the result is possible, a pile of them is not), each
 * with its own budget of characters actually scanned, so total work has a fixed ceiling. Several starts can
 * pair with the same closing brace when a `{` sits inside a JSON string, so the first start (from the
 * right) whose text parses wins, else the rightmost one, so the error can quote it.
 */
function lastBareObject(text: string): string | undefined {
  let end = text.lastIndexOf('}');
  for (let tried = 0; end !== -1 && tried < MAX_CLOSING_BRACES; tried++) {
    const first = text.lastIndexOf('{', end);
    // No `{` before this brace: nothing further left can match either.
    if (first === -1) return undefined;
    let budget = MAX_SCAN_CHARS_PER_BRACE;
    let rightmost: string | undefined;
    for (
      let start = first;
      start !== -1 && budget > 0;
      start = start === 0 ? -1 : text.lastIndexOf('{', start - 1)
    ) {
      const { matches, scanned } = balancesAt(text, start, end);
      budget -= scanned;
      if (!matches) continue;
      const candidate = text.slice(start, end + 1);
      if (parses(candidate)) return candidate;
      rightmost ??= candidate;
    }
    if (rightmost !== undefined) return rightmost;
    end = end === 0 ? -1 : text.lastIndexOf('}', end - 1);
  }
  return undefined;
}

/** The strictly last fenced ```json block, else the strictly last balanced top-level `{...}` object. */
export function findJsonInText(finalText: string): string | undefined {
  const text = finalText.length > MAX_TEXT_CHARS ? finalText.slice(-MAX_TEXT_CHARS) : finalText;
  const fenced = Array.from(text.matchAll(FENCE), (m) => (m[1] ?? '').trim());
  return fenced.at(-1) ?? lastBareObject(text);
}

/**
 * Reads the agent's result: `ORCHESTRA_RESULT.json` at the worktree root if present (it is always deleted),
 * else the last JSON object in `finalText`. A file that exists but is unusable is an error, never a
 * fallback to the text: the agent meant the file.
 */
export function extractResult<S extends ResultSchemaId>(
  worktree: string,
  finalText: string,
  schema: S,
): ExtractedResult<S> {
  const file = readResultFile(worktree);
  const source = file.found ? 'file' : 'text';
  let raw: string;
  if (file.found) {
    if ('error' in file) return { ok: false, errors: [file.error], raw: '', source };
    raw = file.text;
  } else {
    const candidate = findJsonInText(finalText);
    if (candidate === undefined) {
      return {
        ok: false,
        errors: [`no ${RESULT_FILE} and no JSON object in the final message`],
        raw: '',
        source: 'none',
      };
    }
    raw = candidate;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const where = file.found ? RESULT_FILE : 'the JSON in the final message';
    return { ok: false, errors: [`${where} is not valid JSON: ${(e as Error).message}`], raw, source };
  }
  const result = VALIDATORS[schema](parsed);
  return result.ok
    ? { ok: true, value: result.value, source }
    : { ok: false, errors: result.errors, raw, source };
}

/**
 * True when a run left no result at all: no `ORCHESTRA_RESULT.json` and no JSON object in `finalText`. Unlike
 * `extractResult` it has no side effect (the result file stays), so a caller can ask before extracting.
 */
export function hasNoResult(worktree: string, finalText: string): boolean {
  // lstat, as readResultFile does: a link or a directory in its place also counts as the agent's result.
  let fileThere = true;
  try {
    lstatSync(path.join(worktree, RESULT_FILE));
  } catch {
    fileThere = false;
  }
  return !fileThere && findJsonInText(finalText) === undefined;
}

/**
 * The follow-up sent in the same session to a read-only run (plan, review) whose turn ended without any result.
 * Seen with agy as a reviewer: a command refused by the read-only policy ends its turn with no text, so it is told
 * not to run commands and to give the result from what it has already read.
 */
export function missingResultPrompt(schema: 'plan.v1' | 'review.v1'): string {
  return [
    'Your turn ended without the result.',
    'This run is read-only and commands are refused, so do not run any: use what you have already read, and say in the result what you could not run.',
    `End your final message now with a single JSON object in a \`\`\`json block conforming to orchestra/${schema} (the schema is inlined in ORCHESTRA_TASK.md).`,
  ].join('\n');
}

const MAX_LISTED_ERRORS = 20;

/** The prompt for the single retry after a result failed validation (spec section 8). */
export function buildCorrectionPrompt(errors: string[], schema?: ResultSchemaId): string {
  const listed = errors.slice(0, MAX_LISTED_ERRORS).map((e) => `- ${e}`);
  if (errors.length > MAX_LISTED_ERRORS) listed.push(`- ... and ${errors.length - MAX_LISTED_ERRORS} more`);
  const target = schema === undefined ? 'the required schema' : `orchestra/${schema}`;
  // Plans and reviews come from read-only runs, which cannot write the result file.
  const readOnly = schema === 'plan.v1' || schema === 'review.v1';
  const how = readOnly
    ? 'Fix them and end your final message with the corrected JSON object in a ```json block (the whole object, not only the corrected parts; no changes to the repository).'
    : `Fix them and write the corrected ${RESULT_FILE} (a single JSON object, no other changes to the repository).`;
  return [
    `Your result does not conform to ${target}. Problems found:`,
    '',
    ...listed,
    '',
    how,
    'The schema is inlined in ORCHESTRA_TASK.md.',
  ].join('\n');
}
