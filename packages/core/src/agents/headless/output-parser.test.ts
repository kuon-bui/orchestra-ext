import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OutputCollector, valueAt, type HeadlessOutput } from './output-parser.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function run(output: HeadlessOutput, answerPath: string, chunks: string[]) {
  const c = new OutputCollector(output, answerPath);
  for (const chunk of chunks) c.push(chunk);
  return c.end();
}

function chunked(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

describe('valueAt', () => {
  it('walks a dotted path', () => {
    expect(valueAt({ a: { b: { c: 'x' } } }, 'a.b.c')).toBe('x');
    expect(valueAt({ a: 1 }, 'a')).toBe(1);
  });
  it('is undefined when a step is missing or not an object', () => {
    expect(valueAt({ a: 1 }, 'a.b')).toBeUndefined();
    expect(valueAt({ a: null }, 'a.b')).toBeUndefined();
    expect(valueAt('str', 'a')).toBeUndefined();
    expect(valueAt(undefined, 'a')).toBeUndefined();
    expect(valueAt({}, 'x.y')).toBeUndefined();
  });
  it('does not read inherited properties', () => {
    expect(valueAt({}, 'constructor')).toBeUndefined();
    expect(valueAt({}, '__proto__')).toBeUndefined();
  });
});

describe('text', () => {
  it('answer is the whole stdout, trimmed', () => {
    const raw = fixture('text.txt');
    expect(run('text', '', [raw]).answer).toBe(raw.trim());
    expect(run('text', '', chunked(raw, 5)).answer).toBe(raw.trim());
  });
  it('empty or blank stdout has no answer', () => {
    expect(run('text', '', []).answer).toBeUndefined();
    expect(run('text', '', ['  \n\n']).answer).toBeUndefined();
  });
});

describe('json', () => {
  it('reads the string at answerPath', () => {
    expect(run('json', 'result', [fixture('json.json')]).answer).toBe('ok');
    expect(run('json', 'result', ['{"result":"ok"}']).answer).toBe('ok');
  });
  it('reads a nested answerPath', () => {
    expect(run('json', 'response.text', ['{"response":{"text":"deep"}}']).answer).toBe('deep');
  });
  it('falls back to the last JSON block when stdout has other text', () => {
    expect(run('json', 'result', ['log line\n{"result":"ok"}']).answer).toBe('ok');
    expect(run('json', 'result', ['log\n```json\n{"result":"fenced"}\n```\n']).answer).toBe('fenced');
  });
  it('joins chunks before parsing', () => {
    expect(run('json', 'result', chunked('{"result":"split across chunks"}', 4)).answer).toBe(
      'split across chunks',
    );
  });
  it('a non-string at answerPath, no JSON, or empty stdout is no answer', () => {
    expect(run('json', 'result', ['{"result":5}']).answer).toBeUndefined();
    expect(run('json', 'result', ['{"other":"x"}']).answer).toBeUndefined();
    expect(run('json', 'result', ['plain text']).answer).toBeUndefined();
    expect(run('json', 'result', []).answer).toBeUndefined();
  });
  it('an empty string at answerPath is no answer', () => {
    expect(run('json', 'result', ['{"result":""}']).answer).toBeUndefined();
  });
});

describe('stream-json', () => {
  it('takes the last line that has a string at answerPath', () => {
    const r = run('stream-json', 'result', [fixture('stream.jsonl')]);
    expect(r.answer).toBe('final answer, with ünïcödé và tiếng Việt');
    expect(r.badLines).toBe(0);
  });
  it('gives the same answer for 7-character chunks', () => {
    const r = run('stream-json', 'result', chunked(fixture('stream.jsonl'), 7));
    expect(r.answer).toBe('final answer, with ünïcödé và tiếng Việt');
    expect(r.badLines).toBe(0);
  });
  it('gives the same answer one character at a time', () => {
    const r = run('stream-json', 'result', chunked(fixture('stream.jsonl'), 1));
    expect(r.answer).toBe('final answer, with ünïcödé và tiếng Việt');
  });
  it('parses a final line without a newline', () => {
    const r = run('stream-json', 'result', ['{"result":"a"}\n{"result":"last"}']);
    expect(r.answer).toBe('last');
    expect(r.badLines).toBe(0);
  });
  it('parses CRLF lines', () => {
    const crlf = fixture('stream.jsonl').replace(/\n/g, '\r\n');
    const r = run('stream-json', 'result', chunked(crlf, 7));
    expect(r.answer).toBe('final answer, with ünïcödé và tiếng Việt');
    expect(r.badLines).toBe(0);
  });
  it('counts unparsable lines and still finds the answer', () => {
    const r = run('stream-json', 'result', [fixture('stream-garbage.jsonl')]);
    expect(r.answer).toBe('the answer');
    expect(r.badLines).toBe(3);
    expect(run('stream-json', 'result', chunked(fixture('stream-garbage.jsonl'), 7)).badLines).toBe(3);
  });
  it('blank lines are not bad lines', () => {
    expect(run('stream-json', 'result', ['\n\n{"result":"x"}\n\n']).badLines).toBe(0);
  });
  it('a non-object JSON line parses and just has no answer', () => {
    const r = run('stream-json', 'result', ['42\n{"result":"x"}\n']);
    expect(r.answer).toBe('x');
  });
  it('is undefined when no line has a string at answerPath', () => {
    const r = run('stream-json', 'result', [fixture('stream-no-answer.jsonl')]);
    expect(r.answer).toBeUndefined();
    expect(r.badLines).toBe(0);
  });
  it('an empty string at answerPath does not overwrite an earlier answer', () => {
    expect(run('stream-json', 'result', ['{"result":"real"}\n{"result":""}\n']).answer).toBe('real');
    expect(run('stream-json', 'result', ['{"result":""}\n']).answer).toBeUndefined();
  });
  it('supports a nested answerPath', () => {
    expect(run('stream-json', 'm.text', ['{"m":{"text":"hi"}}\n']).answer).toBe('hi');
  });
});
