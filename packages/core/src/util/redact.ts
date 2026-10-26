// Order matters: more specific prefixes (sk-ant-) must run before the generic ones (sk-).
// Every pattern uses single bounded character classes, so matching stays linear on large inputs.
// A JSON escape (backslash + n/t/r/b/f or uXXXX) before a key is a boundary too: in double-encoded
// text the escape's letter would otherwise count as an identifier character and hide the key.
const BOUNDARY = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrtbf])|(?<=\\u[0-9a-fA-F]{4}))`;

const PATTERNS: ReadonlyArray<readonly [kind: string, re: RegExp]> = [
  // An unterminated block is masked to the end of the text: a truncated key is still a leaked key.
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['anthropic', new RegExp(`${BOUNDARY}sk-ant-[A-Za-z0-9_-]{16,}`, 'g')],
  ['openai', new RegExp(`${BOUNDARY}sk-(?:proj-)?[A-Za-z0-9_-]{20,}`, 'g')],
  ['github', new RegExp(`${BOUNDARY}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})`, 'g')],
  ['aws', new RegExp(`${BOUNDARY}(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])`, 'g')],
  ['google', new RegExp(`${BOUNDARY}AIza[0-9A-Za-z_-]{35}`, 'g')],
  ['slack', new RegExp(`${BOUNDARY}xox[abprs]-[A-Za-z0-9-]{10,}`, 'g')],
];

const BEARER = new RegExp(`${BOUNDARY}(Bearer\\s+)[A-Za-z0-9._~+/=-]{16,}`, 'gi');

export function redactSecrets(text: string): string {
  let out = text;
  for (const [kind, re] of PATTERNS) out = out.replace(re, `[REDACTED:${kind}]`);
  return out.replace(BEARER, '$1[REDACTED:bearer]');
}

type Walked = string | number | boolean | null | undefined | Walked[] | { [key: string]: Walked };

const utf8 = new TextDecoder('utf-8', { fatal: true });

// Bytes would otherwise serialise as a number array that hides the secret from the patterns.
function bytesToText(bytes: Uint8Array): string {
  try {
    return redactSecrets(utf8.decode(bytes));
  } catch {
    return `[binary ${bytes.byteLength} bytes]`;
  }
}

function walk(value: unknown, ancestors: object[]): Walked {
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object' || value === null) return value as Walked;
  if (value instanceof Uint8Array) return bytesToText(value);
  if (ancestors.includes(value)) throw new TypeError('Converting circular structure to JSON');

  ancestors.push(value);
  try {
    if (Array.isArray(value)) return value.map((item) => walk(item, ancestors));
    const out: { [key: string]: Walked } = Object.create(null);
    if (value instanceof Map) {
      for (const [k, v] of value) out[redactSecrets(String(k))] = walk(v, ancestors);
    } else if (value instanceof Error) {
      out.name = walk(value.name, ancestors);
      out.message = walk(value.message, ancestors);
      out.stack = walk(value.stack, ancestors);
    } else if ('toJSON' in value && typeof value.toJSON === 'function') {
      return walk(value.toJSON(), ancestors);
    } else {
      for (const [k, v] of Object.entries(value)) out[redactSecrets(k)] = walk(v, ancestors);
    }
    return out;
  } finally {
    ancestors.pop();
  }
}

/**
 * JSON.stringify of a deep copy whose object keys and string values are redacted (Buffers become
 * redacted UTF-8 text, or `[binary N bytes]` when not valid UTF-8; Maps become plain objects).
 * Redacting values, not the serialised text, keeps the output valid JSON even when a pattern such as
 * an unterminated PEM block runs to the end of its string.
 */
export function stringifyRedacted(value: unknown): string {
  return JSON.stringify(walk(value, []));
}
