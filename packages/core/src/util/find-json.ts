/** Only the end of the reply is searched; a result is the last thing the agent says. */
const MAX_TEXT_CHARS = 256 * 1024;
/** A result is followed by at most a stray brace or two; this many closing braces are tried. */
const MAX_CLOSING_BRACES = 16;
/** Characters scanned per closing brace while looking for its opening one; bounds the adversarial case. */
const MAX_SCAN_CHARS_PER_BRACE = 4_000_000;
const FENCE = /```json[^\S\r\n]*\r?\n([\s\S]*?)```/gi;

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
