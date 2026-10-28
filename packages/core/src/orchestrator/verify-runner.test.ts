import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAlive } from '../util/process-tree.ts';
import {
  MAX_LINE_CHARS,
  MAX_VERIFY_LOG_BYTES,
  RedactedLog,
  createVerifyRunner,
  shellFor,
  verifyEnv,
} from './verify-runner.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-verify-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A command line running a Node script written into the temp dir. */
function nodeScript(name: string, source: string, ...args: string[]): string {
  const file = path.join(dir, `${name}.mjs`);
  writeFileSync(file, source);
  return [process.execPath, file, ...args].map((a) => `"${a}"`).join(' ');
}

const run = (command: string, over: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  createVerifyRunner()({
    command,
    cwd: dir,
    logPath: path.join(dir, 'logs', 'verify.log'),
    timeoutMs: over.timeoutMs ?? 20_000,
    signal: over.signal ?? new AbortController().signal,
  });

const log = () => readFileSync(path.join(dir, 'logs', 'verify.log'), 'utf8');

describe('verify runner', () => {
  it('runs the command line in a shell in the worktree and logs combined output', async () => {
    const command = nodeScript(
      'ok',
      `console.log('out:' + process.cwd()); console.error('err line'); process.exit(0);`,
    );
    const result = await run(`${command} && ${nodeScript('second', `console.log('second ran')`)}`);
    expect(result).toMatchObject({ exitCode: 0, ok: true, timedOut: false, cancelled: false });
    expect(log()).toContain(`out:${dir}`);
    expect(log()).toContain('err line');
    expect(log()).toContain('second ran');
    expect(result.tail).toContain('second ran');
  });

  it('reports a non-zero exit code as a failure', async () => {
    const result = await run(nodeScript('fail', `console.log('boom'); process.exit(3);`));
    expect(result).toMatchObject({ exitCode: 3, ok: false });
    expect(log()).toContain('[orchestra: exit code 3]');
  });

  it('redacts secrets in the log and in the tail, a private key block even when split over chunks', async () => {
    const key = 'sk-ant-' + 'a'.repeat(30);
    const result = await run(
      nodeScript(
        'secret',
        `
        const out = (s) => new Promise((r) => process.stdout.write(s, r));
        await out('token ${key}\\n-----BEGIN RSA PRIVATE KEY-----\\nMIIBOgIBAAJBAK');
        await new Promise((r) => setTimeout(r, 200));
        await out('SECRETBODY\\n-----END RSA PRIVATE KEY-----\\nafter the key\\n');
        process.exit(1);
        `,
      ),
    );
    expect(result.ok).toBe(false);
    for (const text of [log(), result.tail]) {
      expect(text).not.toContain(key);
      expect(text).not.toContain('SECRETBODY');
      expect(text).not.toContain('MIIBOgIBAAJBAK');
      expect(text).toContain('[REDACTED:anthropic]');
      expect(text).toContain('[REDACTED:private-key]');
      expect(text).toContain('after the key');
    }
  });

  it('kills the whole process tree on timeout and counts it as a failure', async () => {
    const pidFile = path.join(dir, 'grandchild.pid');
    const sleeper = path.join(dir, 'sleeper.mjs');
    writeFileSync(sleeper, 'setInterval(() => {}, 1000);');
    const parent = nodeScript(
      'parent',
      `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const [node, script] = [process.argv[2], process.argv[3]];
      const c = spawn(node, [script], { stdio: 'ignore' });
      writeFileSync(process.argv[4], String(c.pid));
      console.log('started');
      setInterval(() => {}, 1000);
      `,
      process.execPath,
      sleeper,
      pidFile,
    );
    const startedAt = Date.now();
    const result = await run(parent, { timeoutMs: 1500 });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result).toMatchObject({ exitCode: null, ok: false, timedOut: true });
    expect(log()).toContain('timed out');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const until = Date.now() + 5000;
    while (isAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(isAlive(pid)).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
  });

  it('kills the command when the signal aborts', async () => {
    const controller = new AbortController();
    const pending = run(nodeScript('hang', `console.log('up'); setInterval(() => {}, 1000);`), {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 300);
    expect(await pending).toMatchObject({ ok: false, cancelled: true, exitCode: null });
  });

  it('does not pass Orchestra variables on', async () => {
    expect(verifyEnv({ PATH: '/bin', ORCHESTRA_HOME: '/h', orchestra_token: 'x' })).toEqual({ PATH: '/bin' });
    const marker = path.join(dir, 'env.txt');
    process.env.ORCHESTRA_VERIFY_TEST = 'leak';
    try {
      await run(
        nodeScript(
          'env',
          `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], String(process.env.ORCHESTRA_VERIFY_TEST));`,
          marker,
        ),
      );
    } finally {
      delete process.env.ORCHESTRA_VERIFY_TEST;
    }
    expect(readFileSync(marker, 'utf8')).toBe('undefined');
  });

  it('keeps memory bounded for output without newlines and caps the file', async () => {
    const result = await run(
      nodeScript(
        'flood',
        `
        const chunk = 'x'.repeat(64 * 1024);
        for (let i = 0; i < 320; i++) await new Promise((r) => process.stdout.write(chunk, r));
        process.stdout.write('THE END');
        `,
      ),
    );
    expect(result.ok).toBe(true);
    const size = statSync(path.join(dir, 'logs', 'verify.log')).size;
    expect(size).toBeLessThanOrEqual(MAX_VERIFY_LOG_BYTES + 200);
    expect(size).toBeGreaterThan(MAX_VERIFY_LOG_BYTES - MAX_LINE_CHARS);
    expect(log()).toContain('log truncated');
    expect(result.tail).toContain('THE END');
  });

  it('writes a long line in pieces without splitting a secret', () => {
    const file = path.join(dir, 'logs', 'direct.log');
    const redacted = new RedactedLog(file);
    const key = 'sk-ant-' + 'k'.repeat(40);
    let max = 0;
    for (let i = 0; i < 400; i++) {
      // \r progress output: never a newline.
      redacted.append(`\rprogress ${i} ${'.'.repeat(1000)}${i === 200 ? ` token ${key} ` : ''}`);
      max = Math.max(max, redacted.pendingChars);
    }
    redacted.close();
    expect(max).toBeLessThan(MAX_LINE_CHARS + 2000);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('k'.repeat(10));
    expect(text).toContain('[REDACTED:anthropic]');
    expect(text).toContain('progress 399');
  });

  it('picks the shell explicitly', () => {
    expect(shellFor('npm test', 'win32', { SystemRoot: 'C:\\Windows' })).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '"npm test"'],
      verbatim: true,
    });
    expect(shellFor('npm test', 'linux', {})).toEqual({
      file: '/bin/sh',
      args: ['-c', 'npm test'],
      verbatim: false,
    });
  });
});
