import { describe, expect, it } from 'vitest';
import { redactSecrets, stringifyRedacted } from './redact.ts';

// Fake keys are assembled at runtime so no secret-shaped literal sits in the repo.
const a = (n: number) => 'a1B2'.repeat(Math.ceil(n / 4)).slice(0, n);

const CASES: Array<[kind: string, secret: string]> = [
  ['anthropic', `sk-ant-api03-${a(40)}`],
  ['openai', `sk-${a(48)}`],
  ['openai', `sk-proj-${a(40)}_${a(20)}-x`],
  ['github', `ghp_${a(36)}`],
  ['github', `gho_${a(36)}`],
  ['github', `github_pat_${a(22)}_${a(40)}`],
  ['aws', 'AKIAIOSFODNN7EXAMPLE'],
  ['google', `AIza${a(35)}`],
  ['slack', 'xoxb-123456789012-abcdefABCDEF'],
  ['slack', 'xoxp-1234567890-0987654321-abcdef'],
];

describe('redactSecrets', () => {
  it.each(CASES)('masks a %s key', (kind, secret) => {
    const out = redactSecrets(`before ${secret} after`);
    expect(out).toBe(`before [REDACTED:${kind}] after`);
  });

  it('masks bearer tokens but keeps the scheme word', () => {
    const out = redactSecrets(`Authorization: Bearer ${a(40)}.${a(10)}`);
    expect(out).toBe('Authorization: Bearer [REDACTED:bearer]');
    expect(redactSecrets(`bearer ${a(24)}`)).toBe('bearer [REDACTED:bearer]');
  });

  it('masks PEM private key blocks, including unterminated ones', () => {
    const body = `${a(64)}\n${a(64)}`;
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    expect(redactSecrets(`k:\n${pem}\ndone`)).toBe('k:\n[REDACTED:private-key]\ndone');
    expect(redactSecrets(`-----BEGIN PRIVATE KEY-----\n${body}`)).toBe('[REDACTED:private-key]');
  });

  it('masks several secrets in one text', () => {
    const out = redactSecrets(`a=${CASES[0]![1]} b=${CASES[3]![1]}`);
    expect(out).toBe('a=[REDACTED:anthropic] b=[REDACTED:github]');
  });

  it('leaves ordinary text untouched', () => {
    const text = [
      'The task-force skipped sk-1 and ask-me-anything-about-things-in-the-repository.',
      'Bearer of bad news; use a bearer token. AKIA is a prefix. AIza is too.',
      'git commit -m "fix: ghp_ is the GitHub prefix" src/some-long-file-name-here.ts',
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    ].join('\n');
    expect(redactSecrets(text)).toBe(text);
  });

  it('does not match a key embedded in a longer identifier', () => {
    const text = `my_sk-${a(30)} xAKIAIOSFODNN7EXAMPLE AKIAIOSFODNN7EXAMPLE2`;
    expect(redactSecrets(text)).toBe(text);
  });

  it('stays fast on ~1 MB of adversarial input', () => {
    const chunks = [
      'sk-'.repeat(1000),
      'Bearer '.repeat(1000),
      `${'-'.repeat(5)}BEGIN PRIVATE KEY${'-'.repeat(5)}`.repeat(200),
      'x'.repeat(500_000),
      `sk-ant-${'-_'.repeat(100)}`.repeat(500),
      'AKIA'.repeat(10_000),
    ];
    const big = chunks.join(' ').padEnd(1_000_000, 'ab ');
    const start = performance.now();
    redactSecrets(big);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('stringifyRedacted', () => {
  it('redacts nested string values and keeps the output valid JSON', () => {
    const secret = `sk-ant-${a(30)}`;
    const json = stringifyRedacted({
      a: [{ b: `x ${secret}` }],
      n: 1,
      key: '-----BEGIN PRIVATE KEY-----\nabc',
    });
    expect(json).not.toContain(secret);
    expect(JSON.parse(json)).toEqual({
      a: [{ b: 'x [REDACTED:anthropic]' }],
      n: 1,
      key: '[REDACTED:private-key]',
    });
  });

  it('serialises Error instances', () => {
    const parsed = JSON.parse(stringifyRedacted({ err: new Error('boom') }));
    expect(parsed.err).toMatchObject({ name: 'Error', message: 'boom' });
  });
});
