import { readdirSync } from 'node:fs';
import { RUN_KINDS } from '@orchestra/protocol';
import { describe, expect, it, vi } from 'vitest';
import { buildPrompt } from './prompts.ts';
import { resultSchemaFor } from './result-extractor.ts';

const FAILING_LOG = 'FAIL src/a.test.ts\nAssertionError: expected 1 to be 2';

const promptFor = (kind: (typeof RUN_KINDS)[number]) =>
  buildPrompt(kind, kind === 'integrate_fix' ? { failingLog: FAILING_LOG } : {});

describe('buildPrompt', () => {
  it('has exactly one template per run kind', () => {
    const files = readdirSync(new URL('./prompts/', import.meta.url)).sort();
    expect(files).toEqual(RUN_KINDS.map((k) => `${k}.md`).sort());
  });

  it.each(RUN_KINDS)('%s prompt', (kind) => {
    expect(promptFor(kind)).toMatchSnapshot();
  });

  it.each(RUN_KINDS)('%s prompt starts by reading the task file and ends with its result schema', (kind) => {
    const prompt = promptFor(kind).trimEnd();
    expect(prompt.startsWith('Read ORCHESTRA_TASK.md')).toBe(true);
    const lastLine = prompt.split('\n').at(-1) ?? '';
    expect(lastLine).toContain(`conforming to orchestra/${resultSchemaFor(kind)}`);
    if (kind === 'plan' || kind === 'review') {
      // A read-only run cannot write the result file: its result is the JSON block of its final message.
      expect(lastLine).toContain('end your final message with a single JSON object in a ```json block');
      expect(lastLine).toContain('Do not write ORCHESTRA_RESULT.json');
    } else {
      expect(lastLine).toContain('When you are done, write ORCHESTRA_RESULT.json');
    }
  });

  it('keeps read-only kinds from editing and points the reviewer at the diff file', () => {
    for (const kind of ['plan', 'review'] as const) expect(promptFor(kind)).toContain('Do not modify files');
    expect(promptFor('review')).toContain('ORCHESTRA_DIFF.patch');
    for (const kind of ['implement', 'fix'] as const) expect(promptFor(kind)).toContain('(its paths)');
  });

  it('puts the failing command log into the integrate_fix prompt, fenced and verbatim', () => {
    const prompt = buildPrompt('integrate_fix', { failingLog: 'cost $& and $1\n```\nnested' });
    expect(prompt).toContain('cost $& and $1\n```\nnested');
    expect(prompt).toContain('````\ncost');
    expect(() => buildPrompt('integrate_fix')).toThrow('failing command log');
  });

  it('keeps only the tail of a very long log', () => {
    const prompt = buildPrompt('integrate_fix', { failingLog: `${'x'.repeat(20_000)}\nTHE END` });
    expect(prompt).toContain('earlier output omitted');
    expect(prompt).toContain('THE END');
    // The template plus at most 8000 characters of log, the omission marker and the fences.
    const templateLength = buildPrompt('integrate_fix', { failingLog: '' }).length;
    expect(prompt.length).toBeLessThan(templateLength + 8_100);
  });

  it('uses the templates embedded by the single executable build when they are defined', async () => {
    vi.resetModules();
    vi.stubGlobal('__ORCHESTRA_PROMPTS__', { plan: 'embedded plan prompt' });
    try {
      const fresh = await import('./prompts.ts');
      expect(fresh.buildPrompt('plan')).toBe('embedded plan prompt');
      expect(() => fresh.buildPrompt('review')).toThrow('no prompt template');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
