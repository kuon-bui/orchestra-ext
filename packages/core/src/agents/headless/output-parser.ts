import { findJsonInText } from '../../util/find-json.ts';

/** How a headless CLI prints its answer on stdout. */
export type HeadlessOutput = 'json' | 'stream-json' | 'text';

/** `'a.b.c'` lookup through own properties; anything that is not an object on the way gives `undefined`. */
export function valueAt(obj: unknown, dotPath: string): unknown {
  let current = obj;
  for (const key of dotPath.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function stringAt(obj: unknown, answerPath: string): string | undefined {
  const value = valueAt(obj, answerPath);
  // An empty string is no answer (like empty stdout in `text` mode), and must not overwrite an earlier one.
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Collects a headless CLI's stdout (raw, UTF-8 decoded chunks) and extracts the final answer.
 * `text`: the whole stdout, trimmed. `json`: the string at `answerPath` of the whole stdout, else of the
 * last JSON block in it. `stream-json`: the string at `answerPath` of the last JSON line that has one;
 * lines that do not parse are counted in `badLines`.
 */
export class OutputCollector {
  private readonly output: HeadlessOutput;
  private readonly answerPath: string;
  /** `text` and `json`: all of stdout. `stream-json`: the unfinished last line. */
  private buffer = '';
  private answer: string | undefined;
  private badLines = 0;

  constructor(output: HeadlessOutput, answerPath: string) {
    this.output = output;
    this.answerPath = answerPath;
  }

  push(chunk: string): void {
    this.buffer += chunk;
    if (this.output !== 'stream-json') return;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.line(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
  }

  end(): { answer?: string; badLines: number } {
    if (this.output === 'stream-json') {
      this.line(this.buffer);
      this.buffer = '';
    }
    const answer = this.output === 'stream-json' ? this.answer : this.finalAnswer();
    return answer === undefined ? { badLines: this.badLines } : { answer, badLines: this.badLines };
  }

  private line(raw: string): void {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text.trim() === '') return;
    const parsed = tryParse(text);
    if (!parsed.ok) {
      this.badLines++;
      return;
    }
    this.answer = stringAt(parsed.value, this.answerPath) ?? this.answer;
  }

  private finalAnswer(): string | undefined {
    if (this.output === 'text') {
      const trimmed = this.buffer.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    const whole = tryParse(this.buffer);
    if (whole.ok) return stringAt(whole.value, this.answerPath);
    const block = findJsonInText(this.buffer);
    if (block === undefined) return undefined;
    const parsed = tryParse(block);
    return parsed.ok ? stringAt(parsed.value, this.answerPath) : undefined;
  }
}
