// Order matters: more specific prefixes (sk-ant-) must run before the generic ones (sk-).
// Every pattern uses single bounded character classes, so matching stays linear on large inputs.
const BOUNDARY = String.raw`(?<![A-Za-z0-9_])`;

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

const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

export function redactSecrets(text: string): string {
  let out = text;
  for (const [kind, re] of PATTERNS) out = out.replace(re, `[REDACTED:${kind}]`);
  return out.replace(BEARER, '$1[REDACTED:bearer]');
}

function redactingReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

/**
 * JSON.stringify with every string value redacted. Redacting values (not the serialised text)
 * keeps the output valid JSON even when a pattern such as an unterminated PEM block runs to the end.
 */
export function stringifyRedacted(value: unknown): string {
  return JSON.stringify(value, redactingReplacer);
}
