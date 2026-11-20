import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RESULT_FILE,
  buildCorrectionPrompt,
  extractResult,
  findJsonInText,
  hasNoResult,
  missingResultPrompt,
  resultSchemaFor,
} from './result-extractor.ts';

let base: string;
let worktree: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-result-')));
  worktree = path.join(base, 'worktree');
  mkdirSync(worktree);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

const report = { status: 'done', summary: 'did it', changedFiles: ['a.ts'] };
const resultPath = () => path.join(worktree, RESULT_FILE);

describe('extractResult from ORCHESTRA_RESULT.json', () => {
  it('reads and validates the file, then deletes it', () => {
    writeFileSync(resultPath(), JSON.stringify(report));
    const result = extractResult(worktree, 'ignored text {"status":"blocked"}', 'report.v1');
    expect(result).toEqual({ ok: true, value: report, source: 'file' });
    expect(existsSync(resultPath())).toBe(false);
  });

  it('prefers the file over a JSON object in the text', () => {
    writeFileSync(resultPath(), JSON.stringify(report));
    const result = extractResult(
      worktree,
      '```json\n{"status":"partial","summary":"x","changedFiles":[]}\n```',
      'report.v1',
    );
    expect(result.ok && result.value.status).toBe('done');
  });

  it('is an error, not a fallback to the text, when the file is not valid JSON', () => {
    writeFileSync(resultPath(), '{"status": "done",');
    const result = extractResult(worktree, JSON.stringify(report), 'report.v1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.raw).toBe('{"status": "done",');
      expect(result.errors[0]).toContain('is not valid JSON');
      expect(result.source).toBe('file');
    }
    expect(existsSync(resultPath())).toBe(false);
  });

  it('reports schema errors with the raw text and still deletes the file', () => {
    writeFileSync(resultPath(), JSON.stringify({ status: 'finished', summary: 's' }));
    const result = extractResult(worktree, '', 'report.v1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join('\n')).toContain('changedFiles');
      expect(result.errors.join('\n')).toContain('/status');
      expect(result.raw).toContain('finished');
    }
    expect(existsSync(resultPath())).toBe(false);
  });

  it('refuses a file larger than 1 MiB', () => {
    writeFileSync(resultPath(), JSON.stringify({ ...report, summary: 'x'.repeat(1024 * 1024) }));
    const result = extractResult(worktree, '', 'report.v1');
    expect(!result.ok && result.errors[0]).toContain('larger than');
    expect(existsSync(resultPath())).toBe(false);
  });

  it('does not follow a link that points outside the worktree', (ctx) => {
    const secret = path.join(base, 'secret.json');
    writeFileSync(secret, JSON.stringify(report));
    try {
      symlinkSync(secret, resultPath(), 'file');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') ctx.skip();
      throw e;
    }
    const result = extractResult(worktree, '', 'report.v1');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]).toContain('not a regular file');
    expect(readFileSync(secret, 'utf8')).toBe(JSON.stringify(report));
    expect(existsSync(resultPath())).toBe(false);
  });

  it('reports a directory in its place without following it', () => {
    mkdirSync(resultPath());
    const result = extractResult(worktree, JSON.stringify(report), 'report.v1');
    expect(!result.ok && result.errors[0]).toContain('not a regular file');
  });
});

describe('extractResult from the final text', () => {
  const review = {
    verdict: 'approve',
    summary: 'ok',
    issues: [],
    acceptanceCheck: [{ criterion: 'c', met: true }],
  };

  it('takes the last fenced json block', () => {
    const text = `First draft:\n\`\`\`json\n{"status":"blocked","summary":"x","changedFiles":[]}\n\`\`\`\nFinal:\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\nDone.`;
    expect(extractResult(worktree, text, 'report.v1')).toEqual({ ok: true, value: report, source: 'text' });
  });

  it('takes a bare trailing object', () => {
    const text = `All done, result: ${JSON.stringify(review)}`;
    expect(extractResult(worktree, text, 'review.v1')).toEqual({ ok: true, value: review, source: 'text' });
  });

  it('prefers a fenced block over a later bare object', () => {
    const text = `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\nand also {"unrelated": true}`;
    expect(extractResult(worktree, text, 'report.v1').ok).toBe(true);
  });

  it('matches braces inside strings and nested objects', () => {
    const tricky = { ...report, summary: 'closed } early { and "quoted \\" } too', testsRun: ['a'] };
    const text = `note {not json\nresult ${JSON.stringify(tricky)}`;
    const result = extractResult(worktree, text, 'report.v1');
    expect(result).toEqual({ ok: true, value: tricky, source: 'text' });
  });

  it('finds the trailing object after any number of brace snippets', () => {
    const snippets = 'if (x) { y(); }\n';
    for (const count of [999, 1001, 20_000]) {
      const text = `${snippets.repeat(count)}${JSON.stringify(report)}`;
      expect(extractResult(worktree, text, 'report.v1')).toEqual({ ok: true, value: report, source: 'text' });
    }
  });

  it('ignores a stray closing brace after the result, however many brace snippets precede it', () => {
    const snippets = 'if (x) { y(); }\n';
    for (const count of [0, 1000, 2000, 10_000]) {
      const text = `${snippets.repeat(count)}${JSON.stringify(report)}\n} done`;
      expect(extractResult(worktree, text, 'report.v1')).toEqual({ ok: true, value: report, source: 'text' });
    }
  });

  it('does not take long on braces that never balance', () => {
    const started = Date.now();
    const text = `${'{'.repeat(50_000)}"}${'x'.repeat(200_000)}`;
    expect(findJsonInText(text)).toBeUndefined();
    // Was ~4 s before the scan was bounded per closing brace; the bound is generous to stay stable on CI.
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('takes the strictly last object: a later brace snippet is an error, not a fallback to an earlier one', () => {
    const text = `${JSON.stringify(report)}\nI also changed the function body {return 1;}`;
    const result = extractResult(worktree, text, 'report.v1');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.raw).toBe('{return 1;}');
  });

  it('takes the strictly last fenced block: a malformed final block after a valid draft is an error', () => {
    const fence = '```';
    const text = [
      `${fence}json\n${JSON.stringify(report)}\n${fence}`,
      'Oops, corrected:',
      `${fence}json\n{"status": "done", "summary": }\n${fence}`,
    ].join('\n');
    const result = extractResult(worktree, text, 'report.v1');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.raw).toBe('{"status": "done", "summary": }');
    expect(!result.ok && result.errors[0]).toContain('not valid JSON');
  });

  it('does not fall back to an earlier valid fenced block when the last one fails the schema', () => {
    const fence = '```';
    const bad = { status: 'done', summary: 5 };
    const text = `${fence}json\n${JSON.stringify(report)}\n${fence}\n${fence}json\n${JSON.stringify(bad)}\n${fence}`;
    const result = extractResult(worktree, text, 'report.v1');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.join('\n')).toContain('/summary');
  });

  it('returns errors and the raw JSON when the object fails the schema', () => {
    const text = 'Here: {"status": "done", "summary": 5}';
    const result = extractResult(worktree, text, 'report.v1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.raw).toBe('{"status": "done", "summary": 5}');
      expect(result.errors.join('\n')).toContain('/summary');
      expect(result.errors.join('\n')).toContain('changedFiles');
    }
  });

  it('is an error when there is no JSON at all', () => {
    const result = extractResult(worktree, 'I forgot to write the result.', 'report.v1');
    expect(result).toMatchObject({ ok: false, raw: '', source: 'none' });
  });

  it('is an error when a fenced block is not valid JSON', () => {
    const result = extractResult(worktree, '```json\n{"status": done}\n```', 'report.v1');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.raw).toBe('{"status": done}');
  });

  it('gives up on a reply full of unmatched braces instead of scanning forever', () => {
    const started = Date.now();
    expect(findJsonInText('{'.repeat(200_000))).toBeUndefined();
    expect(findJsonInText('}'.repeat(200_000))).toBeUndefined();
    expect(findJsonInText('{ }'.repeat(50_000))).toBe('{ }');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('resultSchemaFor', () => {
  it('maps run kinds to result schemas', () => {
    expect(resultSchemaFor('plan')).toBe('plan.v1');
    expect(resultSchemaFor('review')).toBe('review.v1');
    for (const kind of ['implement', 'fix', 'integrate_fix'] as const) {
      expect(resultSchemaFor(kind)).toBe('report.v1');
    }
  });
});

describe('buildCorrectionPrompt', () => {
  it('lists every error and names the schema and the result file', () => {
    const prompt = buildCorrectionPrompt(
      ['/summary must be string', "/ must have required property 'changedFiles'"],
      'report.v1',
    );
    expect(prompt).toContain('- /summary must be string');
    expect(prompt).toContain("- / must have required property 'changedFiles'");
    expect(prompt).toContain('orchestra/report.v1');
    expect(prompt).toContain(RESULT_FILE);
  });

  it('asks a read-only run for the corrected JSON in its final message, not in the result file', () => {
    for (const schema of ['plan.v1', 'review.v1'] as const) {
      const prompt = buildCorrectionPrompt(['/summary must be string'], schema);
      expect(prompt).toContain(`orchestra/${schema}`);
      expect(prompt).toContain('end your final message with the corrected JSON object');
      expect(prompt).not.toContain(RESULT_FILE);
    }
  });

  it('caps a very long error list', () => {
    const errors = Array.from({ length: 30 }, (_, i) => `error ${i}`);
    const prompt = buildCorrectionPrompt(errors);
    expect(prompt).toContain('- error 19');
    expect(prompt).not.toContain('- error 20');
    expect(prompt).toContain('... and 10 more');
  });
});

describe('hasNoResult', () => {
  it('is true when there is neither a result file nor a JSON object in the text', () => {
    expect(hasNoResult(worktree, '')).toBe(true);
    expect(hasNoResult(worktree, 'I looked at the diff.')).toBe(true);
  });

  it('is false with a JSON object in the text, even one that fails the schema', () => {
    expect(hasNoResult(worktree, '```json\n{"verdict":"nope"}\n```')).toBe(false);
  });

  it('is false with a result file, and leaves the file in place', () => {
    writeFileSync(resultPath(), JSON.stringify(report));
    expect(hasNoResult(worktree, '')).toBe(false);
    expect(existsSync(resultPath())).toBe(true);
  });
});

describe('missingResultPrompt', () => {
  it('asks a read-only run for the JSON in its final message and tells it not to run commands', () => {
    const prompt = missingResultPrompt('review.v1');
    expect(prompt).toContain('orchestra/review.v1');
    expect(prompt).toContain('```json');
    expect(prompt).toMatch(/do not run any/i);
  });
});
