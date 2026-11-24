import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@orchestra/protocol';
import { collect, makeTempDir, recordingHooks, waitFor } from '../../../test/helpers/mock-adapter.ts';
import type { TempDir } from '../../../test/helpers/mock-adapter.ts';
import { isAlive } from '../../util/process-tree.ts';
import { AgentCrashedError, RunTimeoutError } from '../errors.ts';
import type { AgentSession, SessionHooks, StartSessionOptions } from '../types.ts';
import { HeadlessAdapter, HeadlessNoAnswerError, buildInvocation } from './headless-adapter.ts';
import type { HeadlessAdapterOptions } from './headless-adapter.ts';

const TEST_CLI = fileURLToPath(new URL('./test-cli.mjs', import.meta.url));
const PROMPT = 'Dòng 1 "quoted"\nline 2 \'x\' $HOME %PATH%';

let tmp: TempDir;
beforeEach(() => {
  tmp = makeTempDir('orchestra-headless-');
});
afterEach(() => tmp.cleanup());

function adapter(
  mode: string,
  extra: Partial<HeadlessAdapterOptions> = {},
  env: Record<string, string> = {},
): HeadlessAdapter {
  return new HeadlessAdapter({
    id: 'fake',
    command: process.execPath,
    output: 'stream-json',
    ...extra,
    args: [TEST_CLI, ...(extra.args ?? [])],
    env: { HEADLESS_TEST_MODE: mode, ...env },
  });
}

type Hooks = ReturnType<typeof recordingHooks> & { unmapped: unknown[] };

function hooksWithUnmapped(): Hooks {
  const hooks = recordingHooks();
  const unmapped: unknown[] = [];
  return Object.assign(hooks, { unmapped, onUnmappedUpdate: (u: unknown) => void unmapped.push(u) });
}

function sessionOpts(extra: Partial<StartSessionOptions> = {}): StartSessionOptions {
  return { cwd: tmp.path, mode: 'read_only', ...extra };
}

async function start(
  a: HeadlessAdapter,
  hooks: SessionHooks = recordingHooks(),
  opts: StartSessionOptions = sessionOpts(),
): Promise<AgentSession> {
  return a.startSession(opts, hooks);
}

function noAbort(): AbortSignal {
  return new AbortController().signal;
}

function done(events: AgentEvent[]): Extract<AgentEvent, { kind: 'done' }> {
  const last = events.at(-1);
  expect(last?.kind).toBe('done');
  return last as Extract<AgentEvent, { kind: 'done' }>;
}

describe('prompt delivery', () => {
  const deliveries: [string, string[]][] = [
    ['{prompt}', ['--prompt', '{prompt}']],
    ['{promptFile}', ['--prompt-file', '{promptFile}']],
    ['stdin', []],
  ];
  for (const [name, args] of deliveries) {
    it(`prompt via ${name} arrives intact`, async () => {
      const hooks = hooksWithUnmapped();
      const session = await start(adapter('echo', { args }), hooks);
      const { events, error } = await collect(session.prompt({ text: PROMPT }, noAbort()));
      expect(error).toBeUndefined();
      expect(done(events)).toMatchObject({ stopReason: 'end_turn', finalText: PROMPT });
      expect(events[0]).toEqual({ kind: 'message', channel: 'answer', text: PROMPT });
      const echoed = JSON.parse((hooks.unmapped[0] as { line: string }).line) as { promptFile: string | null };
      if (name === '{promptFile}') {
        expect(echoed.promptFile).toBeTruthy();
        expect(existsSync(echoed.promptFile as string)).toBe(false);
        expect(existsSync(path.dirname(echoed.promptFile as string))).toBe(false);
      }
      await session.close();
    });
  }
});

describe('session basics', () => {
  it('startSession spawns nothing; pid is 0 until the first prompt', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('echo'), hooks);
    expect(session.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(session.pid).toBe(0);
    expect(session.model).toBeUndefined();
    expect(hooks.pids).toEqual([]);
    await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(hooks.pids).toHaveLength(1);
    expect(session.pid).toBe(hooks.pids[0]);
    await session.close();
  });

  it('capabilities', () => {
    expect(adapter('echo').capabilities).toEqual({
      loadSession: false,
      permissions: false,
      usage: false,
      streaming: false,
    });
  });

  it('startSession fails when the command is missing', async () => {
    const a = new HeadlessAdapter({ id: 'fake', command: '/no/such/cli', output: 'text' });
    await expect(start(a)).rejects.toThrow(/command_not_found/);
  });

  it('forwards stderr lines and raw stdout lines', async () => {
    const hooks = hooksWithUnmapped();
    const session = await start(adapter('exit1'), hooks);
    await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(hooks.stderr).toEqual(['boom']);
    expect(hooks.unmapped).toEqual([
      { kind: 'headless_stdout', line: '{"type":"result","result":"partial answer"}' },
    ]);
    await session.close();
  });

  it('text mode: stdout is the answer; empty stdout is done without a message', async () => {
    const a = new HeadlessAdapter({
      id: 'fake',
      command: process.execPath,
      args: ['-e', "process.stdout.write('  plain review \\n')"],
      output: 'text',
    });
    const session = await start(a);
    const { events } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(events).toEqual([
      { kind: 'message', channel: 'answer', text: 'plain review' },
      { kind: 'done', stopReason: 'end_turn', finalText: 'plain review' },
    ]);
    const empty = new HeadlessAdapter({ id: 'e', command: process.execPath, args: ['-e', ''], output: 'text' });
    const s2 = await start(empty);
    const r2 = await collect(s2.prompt({ text: 'x' }, noAbort()));
    expect(r2.events).toEqual([{ kind: 'done', stopReason: 'end_turn', finalText: '' }]);
    expect(r2.error).toBeUndefined();
  });
});

describe('output', () => {
  it('stream-json split across chunks, last line without a newline', async () => {
    const session = await start(adapter('chunks'));
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(error).toBeUndefined();
    expect(events).toEqual([
      { kind: 'message', channel: 'answer', text: 'câu trả lời chia nhỏ ✓' },
      { kind: 'done', stopReason: 'end_turn', finalText: 'câu trả lời chia nhỏ ✓' },
    ]);
    await session.close();
  });

  it('non-zero exit fails the run even with an answer', async () => {
    const session = await start(adapter('exit1'));
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(done(events)).toMatchObject({ stopReason: 'error', finalText: 'partial answer' });
    expect(events.filter((e) => e.kind === 'message')).toEqual([]);
    expect(error).toBeInstanceOf(AgentCrashedError);
    expect((error as AgentCrashedError).exitCode).toBe(1);
    expect((error as AgentCrashedError).stderrTail.join('\n')).toContain('boom');
    // The reason the user reads carries the exit code and the last stderr line (spec 4.2).
    expect((error as Error).message).toBe('agent exited unexpectedly (exit code 1): boom');
    await session.close();
  });

  it('exit 0 without an answer fails the run in json/stream-json', async () => {
    const a = new HeadlessAdapter({
      id: 'fake',
      command: process.execPath,
      args: ['-e', 'console.log(\'{"other":1}\'); console.error("warn: first"); console.error("warn: last")'],
      output: 'json',
    });
    const session = await start(a);
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(done(events)).toMatchObject({ stopReason: 'error', finalText: '' });
    expect(error).toBeInstanceOf(HeadlessNoAnswerError);
    expect(error).not.toBeInstanceOf(AgentCrashedError);
    expect((error as Error).message).toBe(
      "headless agent gave no answer (exit code 0, output json, answerPath 'result'): warn: last",
    );
    expect((error as HeadlessNoAnswerError).stderrTail).toEqual(['warn: first', 'warn: last']);
  });

  it('stops and fails when stdout exceeds the output limit', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('big', { maxOutputChars: 5000 }), hooks);
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(done(events)).toMatchObject({ stopReason: 'error', finalText: '' });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/exceeded/);
    await waitFor(() => !isAlive(hooks.pids[0] as number));
  });
});

describe('timeouts and cancel', () => {
  it('idle timeout kills the process and throws RunTimeoutError', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang', { idleTimeoutMs: 300 }), hooks);
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(done(events)).toMatchObject({ stopReason: 'error' });
    expect(error).toBeInstanceOf(RunTimeoutError);
    expect(error).toMatchObject({ kind: 'idle', timeoutMs: 300, killed: true });
    expect(isAlive(hooks.pids[0] as number)).toBe(false);
  });

  it('hard timeout fires while output keeps the process non-idle', async () => {
    const a = new HeadlessAdapter({
      id: 'fake',
      command: process.execPath,
      args: ['-e', 'setInterval(() => process.stdout.write("."), 50)'],
      output: 'text',
      idleTimeoutMs: 5000,
      hardTimeoutMs: 400,
    });
    const hooks = recordingHooks();
    const session = await start(a, hooks);
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(done(events)).toMatchObject({ stopReason: 'error' });
    expect(error).toMatchObject({ kind: 'hard', timeoutMs: 400, killed: true });
    expect(isAlive(hooks.pids[0] as number)).toBe(false);
  });

  it("the agent's own timeouts win over the session's", async () => {
    const started = Date.now();
    const session = await start(
      adapter('hang', { idleTimeoutMs: 300 }),
      recordingHooks(),
      sessionOpts({ timeouts: { idleTimeoutMs: 60_000 } }),
    );
    const { error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(error).toMatchObject({ kind: 'idle', timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('session timeouts apply when the agent sets none', async () => {
    const session = await start(
      adapter('hang'),
      recordingHooks(),
      sessionOpts({ timeouts: { idleTimeoutMs: 250 } }),
    );
    const { error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(error).toMatchObject({ kind: 'idle', timeoutMs: 250 });
  });

  it('aborting the signal kills the tree and ends with cancelled', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang'), hooks);
    const ac = new AbortController();
    const result = collect(session.prompt({ text: 'x' }, ac.signal));
    await waitFor(() => hooks.pids.length === 1);
    ac.abort();
    const { events, error } = await result;
    expect(error).toBeUndefined();
    expect(events).toEqual([{ kind: 'done', stopReason: 'cancelled', finalText: '' }]);
    expect(isAlive(hooks.pids[0] as number)).toBe(false);
  });

  it('a signal aborted before the prompt starts spawns nothing', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang'), hooks);
    const ac = new AbortController();
    ac.abort();
    const { events } = await collect(session.prompt({ text: 'x' }, ac.signal));
    expect(events).toEqual([{ kind: 'done', stopReason: 'cancelled', finalText: '' }]);
    expect(hooks.pids).toEqual([]);
  });

  it('an abort that arrives while the prompt file is being written spawns nothing', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('echo', { args: ['--prompt-file', '{promptFile}'] }), hooks);
    const ac = new AbortController();
    const result = collect(session.prompt({ text: 'x' }, ac.signal));
    ac.abort();
    const { events, error } = await result;
    expect(error).toBeUndefined();
    expect(events).toEqual([{ kind: 'done', stopReason: 'cancelled', finalText: '' }]);
    expect(hooks.pids).toEqual([]);
    await session.close();
  });

  it('close() during setup waits for the turn and nothing is spawned', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang', { args: ['--prompt-file', '{promptFile}'] }), hooks);
    const result = collect(session.prompt({ text: 'x' }, noAbort()));
    await session.close();
    const { events } = await result;
    expect(events).toEqual([{ kind: 'done', stopReason: 'cancelled', finalText: '' }]);
    expect(hooks.pids).toEqual([]);
  });

  it('a spawn failure yields done{error} and then throws', async () => {
    const session = await start(adapter('echo'), recordingHooks(), sessionOpts({ cwd: path.join(tmp.path, 'missing') }));
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(events).toEqual([{ kind: 'done', stopReason: 'error', finalText: '' }]);
    expect(error).toBeInstanceOf(Error);
    await session.close();
  });

  it('cancel() ends the running prompt; close() is idempotent', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang'), hooks);
    const result = collect(session.prompt({ text: 'x' }, noAbort()));
    await waitFor(() => hooks.pids.length === 1);
    await session.cancel();
    const { events } = await result;
    expect(events).toEqual([{ kind: 'done', stopReason: 'cancelled', finalText: '' }]);
    await session.close();
    await session.close();
    expect(isAlive(hooks.pids[0] as number)).toBe(false);
  });

  it('close() during a prompt kills the process', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang'), hooks);
    const result = collect(session.prompt({ text: 'x' }, noAbort()));
    await waitFor(() => hooks.pids.length === 1);
    await session.close();
    const { events } = await result;
    expect(done(events).stopReason).toBe('cancelled');
    expect(isAlive(hooks.pids[0] as number)).toBe(false);
  });

  it('a second prompt while one is running is rejected', async () => {
    const hooks = recordingHooks();
    const session = await start(adapter('hang'), hooks);
    const ac = new AbortController();
    const first = collect(session.prompt({ text: 'x' }, ac.signal));
    await waitFor(() => hooks.pids.length === 1);
    const second = await collect(session.prompt({ text: 'y' }, noAbort()));
    expect((second.error as Error).message).toMatch(/already running/);
    ac.abort();
    await first;
    await session.close();
  });

  it('the turn ends when an orphan holds stdout, and the orphan is reaped on close (POSIX)', async () => {
    const pidFile = path.join(tmp.path, 'orphan.pid');
    const hooks = recordingHooks();
    const session = await start(adapter('orphan', {}, { HEADLESS_TEST_PID_FILE: pidFile }), hooks);
    const started = Date.now();
    const { events, error } = await collect(session.prompt({ text: 'x' }, noAbort()));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error).toBeUndefined();
    expect(done(events)).toMatchObject({ stopReason: 'end_turn', finalText: 'orphan answer' });
    const orphan = Number(readFileSync(pidFile, 'utf8'));
    try {
      await session.close();
      // Windows: taskkill /T cannot find descendants once their parent has exited (see agent-process.test.ts),
      // so there the detached orphan is expected to survive; it is killed in `finally`.
      if (process.platform !== 'win32') await waitFor(() => !isAlive(orphan));
    } finally {
      if (isAlive(orphan)) {
        process.kill(orphan);
        await waitFor(() => !isAlive(orphan));
      }
    }
  });
});

describe('follow-up', () => {
  it('carries the first prompt and the previous answer', async () => {
    const session = await start(adapter('echo'));
    const first = await collect(session.prompt({ text: 'first question' }, noAbort()));
    expect(done(first.events).finalText).toBe('first question');
    const second = await collect(session.prompt({ text: 'new text' }, noAbort()));
    expect(done(second.events).finalText).toBe(
      'first question\n\n--- Your previous answer ---\nfirst question\n--- End of previous answer ---\n\nnew text',
    );
    await session.close();
  });

  it('after a failed turn the next prompt still carries the first prompt', async () => {
    const stateFile = path.join(tmp.path, 'flaky.state');
    const session = await start(adapter('flaky', {}, { HEADLESS_TEST_STATE_FILE: stateFile }));
    const first = await collect(session.prompt({ text: 'one' }, noAbort()));
    expect(first.error).toBeInstanceOf(AgentCrashedError);
    const second = await collect(session.prompt({ text: 'two' }, noAbort()));
    expect(second.error).toBeUndefined();
    // The echo CLI answers with the whole prompt it got: the review instructions of the first prompt are kept.
    expect(done(second.events).finalText).toBe(
      'one\n\n--- Your previous answer ---\n(no answer)\n--- End of previous answer ---\n\ntwo',
    );
    await session.close();
  });

  it('after an empty text answer the follow-up still carries the first prompt', async () => {
    const stateFile = path.join(tmp.path, 'empty-then-echo.state');
    // The first run prints nothing (an empty answer); later runs print the prompt they got.
    const script =
      "const fs = require('fs'); let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => {" +
      ' if (!fs.existsSync(process.env.STATE)) fs.writeFileSync(process.env.STATE, "1"); else process.stdout.write(d); });';
    const a = new HeadlessAdapter({
      id: 'fake',
      command: process.execPath,
      args: ['-e', script],
      output: 'text',
      env: { STATE: stateFile },
    });
    const session = await start(a);
    const first = await collect(session.prompt({ text: 'review this' }, noAbort()));
    expect(first.error).toBeUndefined();
    expect(done(first.events)).toMatchObject({ stopReason: 'end_turn', finalText: '' });
    const second = await collect(session.prompt({ text: 'please answer' }, noAbort()));
    expect(second.error).toBeUndefined();
    expect(done(second.events).finalText).toBe(
      'review this\n\n--- Your previous answer ---\n(no answer)\n--- End of previous answer ---\n\nplease answer',
    );
    await session.close();
  });
});

describe('health', () => {
  function marker(): string {
    return path.join(tmp.path, 'prompt-marker');
  }
  const env = () => ({ HEADLESS_TEST_PROMPT_MARKER: marker() });

  it('version: ready with the first stdout line', async () => {
    const a = adapter('version', { healthArgs: [TEST_CLI, '--x'] }, env());
    expect(await a.healthCheck()).toEqual({
      ready: true,
      installed: true,
      authenticated: 'unknown',
      version: 'test-cli 1.2.3',
    });
    expect(existsSync(marker())).toBe(false);
  });

  it('echo mode with --version never gets a prompt', async () => {
    const a = adapter('echo', { healthArgs: [TEST_CLI, '--version'] }, env());
    const h = await a.healthCheck();
    expect(h).toMatchObject({ ready: true, version: 'test-cli 1.2.3' });
    expect(existsSync(marker())).toBe(false);
  });

  it('version-fail: not ready with the last stderr line', async () => {
    const a = adapter('version-fail', { healthArgs: [TEST_CLI, '--x'] }, env());
    const h = await a.healthCheck();
    expect(h).toMatchObject({ ready: false, installed: true, authenticated: 'unknown' });
    expect(h.detail).toContain('bad');
    expect(existsSync(marker())).toBe(false);
  });

  it('missing command: not installed, with a hint', async () => {
    const a = new HeadlessAdapter({
      id: 'fake',
      command: '/no/such/cli',
      output: 'text',
      healthArgs: ['--version'],
    });
    const h = await a.healthCheck();
    expect(h).toMatchObject({
      ready: false,
      installed: false,
      authenticated: 'unknown',
      hint: 'Install the CLI or fix agents.fake.command',
    });
    expect(h.detail).toBeTruthy();
  });

  it('no healthArgs: ready when the command resolves, nothing is run', async () => {
    const a = adapter('echo', {}, env());
    expect(await a.healthCheck()).toEqual({ ready: true, installed: true, authenticated: 'unknown' });
    expect(existsSync(marker())).toBe(false);
  });

  it('times out when the health command hangs', async () => {
    const a = adapter('hang', { healthArgs: [TEST_CLI, '--x'], healthTimeoutMs: 300 }, env());
    const h = await a.healthCheck();
    expect(h).toMatchObject({ ready: false, installed: true });
    expect(h.detail).toMatch(/timed out/);
  });
});

describe('buildInvocation', () => {
  it('{prompt} goes into the args, no stdin', () => {
    expect(buildInvocation(['-p', '{prompt}'], 'hello')).toEqual({ args: ['-p', 'hello'] });
    expect(buildInvocation(['--text={prompt}!'], 'a b')).toEqual({ args: ['--text=a b!'] });
  });
  it('{promptFile} is replaced by the path', () => {
    expect(buildInvocation(['--file', '{promptFile}'], 'hello', '/tmp/p.txt')).toEqual({
      args: ['--file', '/tmp/p.txt'],
    });
  });
  it('neither placeholder: the prompt goes to stdin', () => {
    expect(buildInvocation(['-x'], 'hello')).toEqual({ args: ['-x'], stdin: 'hello' });
  });
  it('replaces in one pass: placeholders and $ patterns inside the prompt stay literal', () => {
    expect(buildInvocation(['{prompt}', '{promptFile}'], 'see {promptFile} $& $1', '/p')).toEqual({
      args: ['see {promptFile} $& $1', '/p'],
    });
  });
});
