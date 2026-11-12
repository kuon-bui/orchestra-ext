import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { AgentEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collect,
  makeTempDir,
  mockAdapter,
  recordingHooks,
  waitFor,
} from '../../../test/helpers/mock-adapter.ts';
import type { RecordingHooks, TempDir } from '../../../test/helpers/mock-adapter.ts';
import { isAlive } from '../../util/process-tree.ts';
import { AgentCrashedError, AgentRequestError, ModelSelectionError, RunTimeoutError } from '../errors.ts';
import type { AgentSession } from '../types.ts';
import { AcpAdapter } from './acp-adapter.ts';
import type { AcpAdapterOptions } from './acp-adapter.ts';

// Each test spawns real Node processes (the mock agent runs TypeScript directly).
vi.setConfig({ testTimeout: 30_000 });

let worktree: TempDir;
let scratch: TempDir;
let outside: TempDir;
const sessions: AgentSession[] = [];

beforeEach(() => {
  worktree = makeTempDir('orchestra-wt-');
  scratch = makeTempDir('orchestra-scn-');
  outside = makeTempDir('orchestra-outside-');
});

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.close();
  worktree.cleanup();
  scratch.cleanup();
  outside.cleanup();
});

async function start(
  scenario: string | object,
  hooks: RecordingHooks = recordingHooks(),
  options: Partial<AcpAdapterOptions> = {},
): Promise<AgentSession> {
  const session = await mockAdapter(scenario, scratch.path, options).startSession(
    { cwd: worktree.path, mode: 'edit' },
    hooks,
  );
  sessions.push(session);
  return session;
}

function run(session: AgentSession, signal = new AbortController().signal) {
  return collect(session.prompt({ text: 'go' }, signal));
}

const kinds = (events: AgentEvent[]) => events.map((e) => e.kind);
const last = (events: AgentEvent[]) => events.at(-1);

describe('AcpAdapter happy path', () => {
  it('maps the implement-ok turn into AgentEvents ending with done', async () => {
    const hooks = recordingHooks();
    const session = await start('implement-ok', hooks);
    expect(session.sessionId).toMatch(/^mock-session-/);
    expect(hooks.pids).toEqual([session.pid]);

    const { events, error } = await run(session);
    expect(error).toBeUndefined();
    expect(events).toEqual([
      { kind: 'message', channel: 'thought', text: 'Starting implementation.' },
      { kind: 'tool_call', id: expect.any(String), title: 'Write src/mock-output.txt', status: 'running' },
      { kind: 'tool_call', id: expect.any(String), title: 'Write src/mock-output.txt', status: 'done' },
      { kind: 'usage', costUsd: 0.0123 },
      { kind: 'message', channel: 'answer', text: 'Implementation complete.' },
      { kind: 'done', stopReason: 'end_turn', finalText: 'Implementation complete.' },
    ]);
    // Agent stderr (the mock logs every request it receives) reaches the transcript hook.
    expect(hooks.stderr.some((l) => l.includes('session/prompt'))).toBe(true);
  });

  it('runs a second prompt on the same session and closes the process', async () => {
    const session = await start({ prompts: [[{ say: 'one' }], [{ say: 'two' }]] });
    expect(last((await run(session)).events)).toMatchObject({ kind: 'done', finalText: 'one' });
    expect(last((await run(session)).events)).toMatchObject({ kind: 'done', finalText: 'two' });
    await session.close();
    expect(isAlive(session.pid)).toBe(false);
  });

  it('reports the agent capabilities after initialize and passes a health check', async () => {
    const adapter = mockAdapter('plan-ok', scratch.path);
    const health = await adapter.healthCheck();
    expect(health).toMatchObject({ ready: true, installed: true, version: '0.0.0' });
    expect(adapter.capabilities.loadSession).toBe(false);
  });

  it('reports a missing command as not installed', async () => {
    const adapter = mockAdapter('plan-ok', scratch.path, { command: 'orchestra-no-such-agent-cli' });
    expect(await adapter.healthCheck()).toMatchObject({ ready: false, installed: false });
    await expect(
      adapter.startSession({ cwd: worktree.path, mode: 'edit' }, recordingHooks()),
    ).rejects.toMatchObject({ code: ErrorCodes.AgentUnavailable, message: 'command_not_found' });
  });

  it('opens a new session when resuming is not supported by the agent', async () => {
    const adapter = mockAdapter('plan-ok', scratch.path);
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', resumeSessionId: 'old-session' },
      recordingHooks(),
    );
    sessions.push(session);
    expect(session.sessionId).toMatch(/^mock-session-/);
  });
});

describe('permission round-trip', () => {
  it('yields permission_request while the hook is pending, then continues on allow', async () => {
    let consumerSawRequest!: () => void;
    const seenByConsumer = new Promise<void>((r) => (consumerSawRequest = r));
    const hooks = recordingHooks({
      // Answers only once the consumer has the event: this would hang if the event were held back
      // until the hook resolved.
      onPermission: async (req) => {
        await seenByConsumer;
        return { optionId: req.options.find((o) => o.kind === 'allow_once')!.optionId };
      },
    });
    const session = await start('permission', hooks);
    const events: AgentEvent[] = [];
    for await (const e of session.prompt({ text: 'go' }, new AbortController().signal)) {
      events.push(e);
      if (e.kind === 'permission_request') consumerSawRequest();
    }
    const request = events.find((e) => e.kind === 'permission_request');
    expect(request).toMatchObject({
      kind: 'permission_request',
      tool: 'Write src/guarded.txt',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(hooks.permissions[0]?.id).toBe((request as { id: string }).id);
    expect(last(events)).toMatchObject({
      kind: 'done',
      stopReason: 'end_turn',
      finalText: expect.stringContaining('Permission granted'),
    });
    expect(existsSync(path.join(worktree.path, 'src', 'guarded.txt'))).toBe(true);
  });

  it('stops the turn when the hook rejects', async () => {
    const hooks = recordingHooks({ onPermission: async () => ({ optionId: 'reject' }) });
    const session = await start('permission', hooks);
    const { events } = await run(session);
    expect(kinds(events)).toContain('permission_request');
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'end_turn' });
    expect(existsSync(path.join(worktree.path, 'src', 'guarded.txt'))).toBe(false);
  });

  it('answers cancelled when the hook returns an unknown option or cancels', async () => {
    for (const decision of [{ optionId: 'bogus' }, { cancelled: true as const }]) {
      const session = await start('permission', recordingHooks({ onPermission: async () => decision }));
      const { events } = await run(session);
      expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'end_turn' });
      expect(existsSync(path.join(worktree.path, 'src', 'guarded.txt'))).toBe(false);
    }
  });

  it('answers a pending permission question cancelled when the prompt is aborted', async () => {
    let hookSignal: AbortSignal | undefined;
    const hooks = recordingHooks({
      onPermission: (_req, signal) => {
        hookSignal = signal;
        return new Promise(() => {});
      },
    });
    const session = await start('permission', hooks);
    const abort = new AbortController();
    const done = run(session, abort.signal);
    await waitFor(() => hookSignal !== undefined);
    abort.abort();
    const { events } = await done;
    expect(hookSignal?.aborted).toBe(true);
    expect(last(events)).toMatchObject({ kind: 'done' });
    expect(existsSync(path.join(worktree.path, 'src', 'guarded.txt'))).toBe(false);
  });
});

describe('fs/* guard', () => {
  const writeScenario = (file: string) => ({
    prompts: [[{ writeFile: { path: file, content: 'data\n', via: 'acp' } }, { say: 'written' }]],
  });

  it('writes inside the worktree through the hook, creating folders', async () => {
    const hooks = recordingHooks();
    const session = await start(writeScenario('src/deep/inside.txt'), hooks);
    const { events, error } = await run(session);
    expect(error).toBeUndefined();
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'end_turn' });
    const target = path.join(worktree.path, 'src', 'deep', 'inside.txt');
    expect(readFileSync(target, 'utf8')).toBe('data\n');
    expect(hooks.writes).toEqual([target]);
  });

  it('reads inside the worktree after asking the read hook', async () => {
    writeFileSync(path.join(worktree.path, 'README.md'), '# hi\n');
    const hooks = recordingHooks();
    const session = await start({ prompts: [[{ readFile: { path: 'README.md' } }]] }, hooks);
    const { error } = await run(session);
    expect(error).toBeUndefined();
    expect(hooks.reads).toEqual([path.join(worktree.path, 'README.md')]);
    expect(hooks.stderr.some((l) => l.includes('"step":"readFile"') && l.includes('"length":5'))).toBe(true);
  });

  it('fails reads of missing files and directories', async () => {
    mkdirSync(path.join(worktree.path, 'src'));
    for (const target of ['missing.txt', 'src']) {
      const session = await start({ prompts: [[{ readFile: { path: target } }]] });
      expect((await run(session)).error).toBeInstanceOf(AgentRequestError);
    }
  });

  it('fails the write when the policy hook denies it', async () => {
    const hooks = recordingHooks({ onFsWrite: () => 'deny' });
    const session = await start(writeScenario('src/denied.txt'), hooks);
    const { error } = await run(session);
    expect(error).toBeInstanceOf(AgentRequestError);
    expect(String((error as Error).message)).toContain('denied by policy');
    expect(existsSync(path.join(worktree.path, 'src', 'denied.txt'))).toBe(false);
  });

  it.each([
    ['a ../ path', () => '../escaped.txt'],
    ['an absolute path outside', () => path.join(outside.path, 'escaped.txt')],
  ])('rejects %s without asking the hook', async (_name, target) => {
    const hooks = recordingHooks();
    const session = await start(writeScenario(target()), hooks);
    const { error } = await run(session);
    expect(error).toBeInstanceOf(AgentRequestError);
    expect(String((error as Error).message)).toContain('outside the worktree');
    expect(hooks.writes).toEqual([]);
    expect(existsSync(path.join(outside.path, 'escaped.txt'))).toBe(false);
    expect(existsSync(path.join(path.dirname(worktree.path), 'escaped.txt'))).toBe(false);
  });

  it('rejects a write through a link that points outside', async (ctx) => {
    const link = path.join(worktree.path, 'link');
    try {
      symlinkSync(outside.path, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') ctx.skip();
      throw e;
    }
    const hooks = recordingHooks();
    const session = await start(writeScenario('link/escaped.txt'), hooks);
    const { error } = await run(session);
    expect(error).toBeInstanceOf(AgentRequestError);
    expect(hooks.writes).toEqual([]);
    expect(existsSync(path.join(outside.path, 'escaped.txt'))).toBe(false);
  });
});

describe('terminal/*', () => {
  const script =
    "require('fs').writeFileSync('term-out.txt', process.cwd()); console.log('hello from terminal')";
  const terminalScenario = { prompts: [[{ terminal: { command: process.execPath, args: ['-e', script] } }]] };

  it('runs an allowed command in the worktree and reports it as terminal events', async () => {
    const hooks = recordingHooks();
    const session = await start(terminalScenario, hooks);
    const { events, error } = await run(session);
    expect(error).toBeUndefined();
    expect(hooks.terminals).toEqual([
      { command: process.execPath, args: ['-e', script], cwd: worktree.path, env: {} },
    ]);
    expect(readFileSync(path.join(worktree.path, 'term-out.txt'), 'utf8')).toBe(worktree.path);
    const terminalEvents = events.filter((e) => e.kind === 'terminal');
    expect(terminalEvents[0]).toEqual({ kind: 'terminal', command: `${process.execPath} -e ${script}` });
    expect(terminalEvents[1]).toMatchObject({
      kind: 'terminal',
      exitCode: 0,
      output: expect.stringContaining('hello from terminal'),
    });
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'end_turn' });
  });

  it('does not run a command the hook denies', async () => {
    const hooks = recordingHooks({ onTerminal: () => 'deny' });
    const session = await start(terminalScenario, hooks);
    const { error } = await run(session);
    expect(error).toBeInstanceOf(AgentRequestError);
    expect(existsSync(path.join(worktree.path, 'term-out.txt'))).toBe(false);
  });
});

describe('timeouts', () => {
  it('idle timeout: cancels, the agent stops, done{error} then RunTimeoutError', async () => {
    const session = await start('hang', recordingHooks(), { idleTimeoutMs: 300, cancelGraceMs: 5000 });
    const started = Date.now();
    const { events, error } = await run(session);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(last(events)).toEqual({ kind: 'done', stopReason: 'error', finalText: 'Working on it...' });
    expect(error).toBeInstanceOf(RunTimeoutError);
    expect(error).toMatchObject({ kind: 'idle', killed: false });
    expect(isAlive(session.pid)).toBe(true);
  });

  it('per-session timeouts override the adapter defaults', async () => {
    const session = await mockAdapter('hang', scratch.path, { cancelGraceMs: 5000 }).startSession(
      { cwd: worktree.path, mode: 'edit', timeouts: { idleTimeoutMs: 300 } },
      recordingHooks(),
    );
    sessions.push(session);
    const { error } = await run(session);
    expect(error).toMatchObject({ kind: 'idle', timeoutMs: 300 });
  });

  it('idle timeout on an agent that ignores cancel: kills the process tree', async () => {
    const session = await start('core:hang-ignore-cancel', recordingHooks(), {
      idleTimeoutMs: 300,
      cancelGraceMs: 300,
    });
    const { events, error } = await run(session);
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'error' });
    expect(error).toMatchObject({ name: 'RunTimeoutError', kind: 'idle', killed: true });
    expect(isAlive(session.pid)).toBe(false);
  });

  it('hard timeout fires even while the agent keeps talking', async () => {
    const session = await start('core:chatty-slow', recordingHooks(), {
      idleTimeoutMs: 1000,
      hardTimeoutMs: 500,
      cancelGraceMs: 5000,
    });
    const { events, error } = await run(session);
    expect(error).toMatchObject({ name: 'RunTimeoutError', kind: 'hard' });
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'error' });
  });

  it('does not count time spent waiting on a permission hook as idle', async () => {
    const hooks = recordingHooks({
      onPermission: (req) =>
        new Promise((r) => setTimeout(() => r({ optionId: req.options[0]!.optionId }), 600)),
    });
    const session = await start('permission', hooks, { idleTimeoutMs: 300 });
    const { events, error } = await run(session);
    expect(error).toBeUndefined();
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'end_turn' });
  });

  it('abort signal sends session/cancel and the turn ends cancelled', async () => {
    const session = await start('hang');
    const abort = new AbortController();
    const done = run(session, abort.signal);
    setTimeout(() => abort.abort(), 200);
    const { events, error } = await done;
    expect(error).toBeUndefined();
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'cancelled' });
  });

  it('cancel() on an agent that ignores it: killed after the grace period, turn ends cancelled', async () => {
    const session = await start('core:hang-ignore-cancel', recordingHooks(), { cancelGraceMs: 300 });
    const done = run(session);
    await new Promise((r) => setTimeout(r, 200));
    await session.cancel();
    const { events, error } = await done;
    expect(error).toBeUndefined();
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'cancelled' });
    expect(isAlive(session.pid)).toBe(false);
    const next = await run(session);
    expect(next.error).toBeInstanceOf(Error);
    expect(next.error).not.toBeInstanceOf(AgentCrashedError);
  });
});

describe('agent process failures', () => {
  it('throws AgentCrashedError when the agent exits mid-prompt', async () => {
    const session = await start('crash');
    const { events, error } = await run(session);
    expect(kinds(events)).not.toContain('done');
    expect(error).toBeInstanceOf(AgentCrashedError);
    expect(error).toMatchObject({ exitCode: 3 });
    expect((error as AgentCrashedError).stderrTail.some((l) => l.includes('"step":"exit"'))).toBe(true);
    // The session is dead from now on.
    expect((await run(session)).error).toBeInstanceOf(AgentCrashedError);
  });

  it('close() during a prompt ends the turn as cancelled and kills the agent', async () => {
    const session = await start('core:hang-ignore-cancel');
    const done = run(session);
    await new Promise((r) => setTimeout(r, 200));
    await session.close();
    const { events } = await done;
    expect(last(events)).toMatchObject({ kind: 'done', stopReason: 'cancelled' });
    expect(isAlive(session.pid)).toBe(false);
  });
});

describe('authentication', () => {
  it('authenticates when session/new requires it', async () => {
    const hooks = recordingHooks();
    const session = await start('core:auth-ok', hooks);
    expect(hooks.stderr.some((l) => l.includes('"method":"authenticate"'))).toBe(true);
    expect(last((await run(session)).events)).toMatchObject({ kind: 'done', finalText: 'Authenticated.' });
  });

  it('does not authenticate when the agent does not ask for it', async () => {
    const hooks = recordingHooks();
    await start('plan-ok', hooks);
    expect(hooks.stderr.some((l) => l.includes('"method":"authenticate"'))).toBe(false);
  });

  it('throws OrchestraError(AgentUnavailable, not_authenticated) and leaves no process', async () => {
    const hooks = recordingHooks();
    const failure = mockAdapter('core:auth-fails', scratch.path).startSession(
      { cwd: worktree.path, mode: 'edit' },
      hooks,
    );
    await expect(failure).rejects.toBeInstanceOf(OrchestraError);
    await expect(failure).rejects.toMatchObject({
      code: ErrorCodes.AgentUnavailable,
      message: 'not_authenticated',
    });
    expect(hooks.pids).toHaveLength(1);
    expect(isAlive(hooks.pids[0]!)).toBe(false);
  });

  it('throws OrchestraError with hint and agentId when authentication fails', async () => {
    const failure = mockAdapter('core:auth-fails', scratch.path, {
      id: 'codex',
      hint: 'Install Codex CLI and run `codex login`',
    }).startSession({ cwd: worktree.path, mode: 'edit' }, recordingHooks());
    await expect(failure).rejects.toMatchObject({
      code: ErrorCodes.AgentUnavailable,
      message: 'not_authenticated',
      data: expect.objectContaining({
        agentId: 'codex',
        hint: 'Install Codex CLI and run `codex login`',
      }),
    });
  });
});

describe('healthCheck', () => {
  it('reports missing command with configured hint', async () => {
    const adapter = new AcpAdapter({
      id: 'codex',
      command: 'non-existent-codex-acp',
      hint: 'Install Codex CLI and run `codex login`',
    });
    const health = await adapter.healthCheck();
    expect(health).toMatchObject({
      ready: false,
      installed: false,
      hint: 'Install Codex CLI and run `codex login`',
    });
  });

  it('reports broken agent with configured hint', async () => {
    const adapter = new AcpAdapter({
      id: 'broken',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      hint: 'Install Codex CLI and run `codex login`',
    });
    const health = await adapter.healthCheck();
    expect(health).toMatchObject({
      ready: false,
      installed: true,
      hint: 'Install Codex CLI and run `codex login`',
    });
  });

  it('detects unauthenticated agent when session requires auth', async () => {
    const adapter = mockAdapter('core:auth-fails', scratch.path, {
      id: 'codex',
      hint: 'Install Codex CLI and run `codex login`',
    });
    const health = await adapter.healthCheck();
    expect(health).toMatchObject({
      ready: false,
      installed: true,
      authenticated: false,
      hint: 'Install Codex CLI and run `codex login`',
    });
  });
});

describe('model selection', () => {
  it('startSession with model sets it and exposes session.model', async () => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', model: 'b/y' },
      hooks,
    );
    sessions.push(session);
    expect(session.model).toBe('b/y');
    expect(session.models).toEqual(['a/x', 'b/y']);
    expect(
      hooks.stderr.some(
        (l) => l.includes('set_config_option') && l.includes('"configId":"model"') && l.includes('"value":"b/y"'),
      ),
    ).toBe(true);
  });

  it('model unset sends no set_config_option and session.model is the current value', async () => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit' },
      hooks,
    );
    sessions.push(session);
    expect(session.model).toBe('a/x');
    expect(hooks.stderr.some((l) => l.includes('set_config_option'))).toBe(false);
  });

  it('fuzzy match ends with ModelSelectionError model_mismatch', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], fuzzyModels: { 'b/y': 'b/y-2' }, prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const failure = adapter.startSession(
      { cwd: worktree.path, mode: 'edit', model: 'b/y' },
      recordingHooks(),
    );
    await expect(failure).rejects.toThrow(ModelSelectionError);
    await expect(failure).rejects.toMatchObject({
      reason: 'model_mismatch',
      requested: 'b/y',
      actual: 'b/y-2',
    });
  });

  it('set error ends with model_unavailable and carries data.details', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], failModels: ['b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const failure = adapter.startSession(
      { cwd: worktree.path, mode: 'edit', model: 'b/y' },
      recordingHooks(),
    );
    await expect(failure).rejects.toThrow(ModelSelectionError);
    await expect(failure).rejects.toMatchObject({
      reason: 'model_unavailable',
      requested: 'b/y',
      details: 'model b/y failed to initialize',
    });
  });

  it('agent without a model option and model set → model_unsupported; model unset → session opens normally', async () => {
    const adapter = mockAdapter(
      { prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const failure = adapter.startSession(
      { cwd: worktree.path, mode: 'edit', model: 'b/y' },
      recordingHooks(),
    );
    await expect(failure).rejects.toThrow(ModelSelectionError);
    await expect(failure).rejects.toMatchObject({
      reason: 'model_unsupported',
      requested: 'b/y',
    });

    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit' },
      recordingHooks(),
    );
    sessions.push(session);
    expect(session.model).toBeUndefined();
    expect(session.models).toBeUndefined();
  });

  it('grouped options are flattened', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], groupModels: true, prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit' },
      recordingHooks(),
    );
    sessions.push(session);
    expect(session.models).toEqual(['a/x', 'b/y']);
  });

  it('healthCheck reports models', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const health = await adapter.healthCheck();
    expect(health.models).toEqual(['a/x', 'b/y']);
  });

  it('the echo of our own set_config_option does not yield model_changed', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'done' }]] },
      scratch.path,
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', model: 'b/y' },
      recordingHooks(),
    );
    sessions.push(session);
    const { events } = await run(session);
    expect(events.map((e) => e.kind)).not.toContain('model_changed');
  });
});

describe('session mode enforcement', () => {
  const modes = ['read-only', 'workspace-write', 'agent'];
  const sessionModes = {
    read_only: 'read-only',
    ask: 'workspace-write',
    allow_listed: 'workspace-write',
  } as const;

  it('sets mode before model when sessionModes is configured and keeps model working', async () => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(
      { modes, defaultMode: 'agent', models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
      { sessionModes },
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', permissionMode: 'ask', model: 'b/y' },
      hooks,
    );
    sessions.push(session);
    expect(session.model).toBe('b/y');
    const configCalls = hooks.stderr
      .filter((l) => l.includes('"method":"session/set_config_option"'))
      .map((l) => JSON.parse(l) as { params: { configId: string; value: string } });
    expect(configCalls.map((c) => [c.params.configId, c.params.value])).toEqual([
      ['mode', 'workspace-write'],
      ['model', 'b/y'],
    ]);
  });

  it('uses opts.permissionMode over opts.mode (edit + read_only selects read-only)', async () => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(
      { modes, defaultMode: 'agent', prompts: [[{ say: 'ok' }]] },
      scratch.path,
      { sessionModes },
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', permissionMode: 'read_only' },
      hooks,
    );
    sessions.push(session);
    expect(
      hooks.stderr.some(
        (l) => l.includes('"method":"session/set_config_option"') && l.includes('"value":"read-only"'),
      ),
    ).toBe(true);
  });

  it.each([
    ['missing mode option', { prompts: [[{ say: 'ok' }]] }, sessionModes, 'ask' as const],
    ['failModes rejects', { modes, defaultMode: 'agent', failModes: ['workspace-write'], prompts: [[{ say: 'ok' }]] }, sessionModes, 'ask' as const],
    ['fuzzyModes mismatch', { modes, defaultMode: 'agent', fuzzyModes: { 'workspace-write': 'agent' }, prompts: [[{ say: 'ok' }]] }, sessionModes, 'ask' as const],
    ['unmapped permissionMode', { modes, defaultMode: 'agent', prompts: [[{ say: 'ok' }]] }, { read_only: 'read-only', ask: 'workspace-write' }, 'allow_listed' as const],
  ])('throws mode_unavailable and closes process without prompt when %s', async (_name, scenario, configuredModes, permMode) => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(scenario, scratch.path, { sessionModes: configuredModes });
    await expect(
      adapter.startSession({ cwd: worktree.path, mode: 'edit', permissionMode: permMode }, hooks),
    ).rejects.toMatchObject({
      code: ErrorCodes.AgentUnavailable,
      message: 'mode_unavailable',
    });
    expect(hooks.pids).toHaveLength(1);
    expect(isAlive(hooks.pids[0]!)).toBe(false);
    expect(hooks.stderr.some((l) => l.includes('session/prompt'))).toBe(false);
  });

  it('sends no mode set_config_option when sessionModes is omitted', async () => {
    const hooks = recordingHooks();
    const adapter = mockAdapter(
      { modes, defaultMode: 'agent', prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const session = await adapter.startSession(
      { cwd: worktree.path, mode: 'edit', permissionMode: 'ask' },
      hooks,
    );
    sessions.push(session);
    expect(hooks.stderr.some((l) => l.includes('session/set_config_option'))).toBe(false);
  });
});
