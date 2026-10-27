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
/** Bounds the quadratic worst case of a reply full of braces that do not form an object. */
const MAX_FAILED_STARTS = 1000;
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

/** The last candidate that parses as JSON, else the last candidate (so the error can quote it). */
function pickCandidate(candidates: string[]): string | undefined {
  return candidates.findLast(parses) ?? candidates.at(-1);
}

/** End index (inclusive) of the object that starts at `start`, honouring JSON strings; -1 if unbalanced. */
function matchObject(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * The last balanced top-level object that parses as JSON, else the last balanced object that does not (so
 * the error can quote it). A stray `{` in prose can pair with a later `}`; an object that does not parse
 * is therefore not skipped over, and the objects inside it are tried too.
 */
function lastBareObject(text: string): string | undefined {
  let good: string | undefined;
  let bad: string | undefined;
  let badEnd = -1;
  let failures = 0;
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    const end = matchObject(text, i);
    const candidate = end === -1 ? undefined : text.slice(i, end + 1);
    if (candidate !== undefined && parses(candidate)) {
      good = candidate;
      i = end;
      continue;
    }
    if (candidate !== undefined && i > badEnd) {
      bad = candidate;
      badEnd = end;
    }
    if (++failures >= MAX_FAILED_STARTS) break;
  }
  return good ?? bad;
}

/** The last fenced ```json block, else the last balanced top-level `{...}` object, of an agent's reply. */
export function findJsonInText(finalText: string): string | undefined {
  const text = finalText.length > MAX_TEXT_CHARS ? finalText.slice(-MAX_TEXT_CHARS) : finalText;
  const fenced = Array.from(text.matchAll(FENCE), (m) => (m[1] ?? '').trim());
  return pickCandidate(fenced) ?? lastBareObject(text);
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

const MAX_LISTED_ERRORS = 20;

/** The prompt for the single retry after a result failed validation (spec section 8). */
export function buildCorrectionPrompt(errors: string[], schema?: ResultSchemaId): string {
  const listed = errors.slice(0, MAX_LISTED_ERRORS).map((e) => `- ${e}`);
  if (errors.length > MAX_LISTED_ERRORS) listed.push(`- ... and ${errors.length - MAX_LISTED_ERRORS} more`);
  const target = schema === undefined ? 'the required schema' : `orchestra/${schema}`;
  return [
    `Your result does not conform to ${target}. Problems found:`,
    '',
    ...listed,
    '',
    `Fix them and write the corrected ${RESULT_FILE} (a single JSON object, no other changes to the repository).`,
    'The schema is inlined in ORCHESTRA_TASK.md.',
  ].join('\n');
}
