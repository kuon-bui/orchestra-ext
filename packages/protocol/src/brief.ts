import type { PlanV1 } from './types.ts';

// Only type imports here: the web-ui bundle loads this module through `@orchestra/protocol/brief`, and the
// package barrel pulls in validators that the webview CSP refuses.

export type BriefWarningReason = 'empty_description' | 'no_paths' | 'vague_criterion';

/** Part of a subtask brief that an agent seeing only that subtask could not act on precisely. */
export type BriefWarning = {
  key: string;
  field: 'description' | 'paths' | 'acceptance';
  reason: BriefWarningReason;
  /** The criterion verbatim, for `vague_criterion`. */
  text?: string;
};

/** Phrases that say a criterion is met without saying how to check it. Matched as whole words, any case. */
export const VAGUE_PHRASES: readonly string[] = [
  'works correctly',
  'works properly',
  'works as expected',
  'as expected',
  'properly',
  'correctly',
  'is correct',
  'no errors',
  'without errors',
  'handles errors',
  'is implemented',
  'is done',
  'hoạt động đúng',
  'chạy đúng',
  'như mong đợi',
  'không lỗi',
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `\b` knows only ASCII letters, so the boundaries are spelled out for Vietnamese.
const PHRASE_PATTERNS = VAGUE_PHRASES.map(
  (phrase) => new RegExp(`(?<![\\p{L}\\p{N}_])${escape(phrase.normalize('NFC'))}(?![\\p{L}\\p{N}_])`, 'iu'),
);

/** Something a reviewer can check: a quoted or code string, a number, an identifier, a path, a call. */
const ANCHOR_PATTERNS: readonly RegExp[] = [
  /[`"“”]/,
  /(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/u, // 'quoted', but not the apostrophe of "don't"
  /\d/,
  /\b[a-z][a-z0-9]*[A-Z]\w*/, // camelCase
  /\b[A-Z][a-z0-9]+[A-Z]\w*/, // PascalCase of two or more parts
  /\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/, // snake_case
  /[\\/]/, // a path
  /\w\.[A-Za-z]{1,5}\b/, // a file name
  /\w\(/, // a call
];

export function hasConcreteAnchor(text: string): boolean {
  return ANCHOR_PATTERNS.some((pattern) => pattern.test(text));
}

function isVague(criterion: string): boolean {
  const text = criterion.normalize('NFC');
  return PHRASE_PATTERNS.some((pattern) => pattern.test(text)) && !hasConcreteAnchor(text);
}

/** The vague parts of each subtask brief, in plan order (spec 2026-12-01-brief-quality, section 4.1). */
export function findVagueBriefs(plan: Pick<PlanV1, 'subtasks'>): BriefWarning[] {
  const warnings: BriefWarning[] = [];
  for (const s of plan.subtasks) {
    if (s.description.trim() === '') {
      warnings.push({ key: s.key, field: 'description', reason: 'empty_description' });
    }
    if (s.paths.length === 0) warnings.push({ key: s.key, field: 'paths', reason: 'no_paths' });
    for (const criterion of s.acceptance) {
      if (isVague(criterion)) {
        warnings.push({ key: s.key, field: 'acceptance', reason: 'vague_criterion', text: criterion });
      }
    }
  }
  return warnings;
}
