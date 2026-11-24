import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentEvent, CoreEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeClock } from '../../test/helpers/fake-clock.ts';
import type { FakeClock } from '../../test/helpers/fake-clock.ts';
import { makeTempDir, mockAdapter } from '../../test/helpers/mock-adapter.ts';
import type { TempDir } from '../../test/helpers/mock-adapter.ts';
import { ScriptedAdapter } from '../../test/helpers/scripted-adapter.ts';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { AgentCrashedError } from '../agents/errors.ts';
import type { AgentAdapter } from '../agents/types.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import type { Asker } from '../policy/permission-broker.ts';
import { readTranscript } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import type { Clock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createTestLogger } from '../util/log.ts';
import { RunManager } from './run-manager.ts';
import type { StartRunInput } from './run-manager.ts';

// Most tests spawn the mock agent (a real Node process).
vi.setConfig({ testTimeout: 30_000 });

let fx: StoreFixture;
let scratch: TempDir;
let asker: ReturnType<typeof vi.fn<Asker>>;
let seen: CoreEvent[];

beforeEach(() => {
  fx = createStoreFixture();
  scratch = makeTempDir('orchestra-run-scn-');
  asker = vi.fn<Asker>(async () => 'deny');
  seen = [];
});
afterEach(() => {
  scratch.cleanup();
  fx.cleanup();
});

function manager(adapter: AgentAdapter, clock: Clock = systemClock) {
  const bus = createEventBus();
  bus.on('*', (e) => seen.push(e));
  const logger = createTestLogger();
  const broker = createPermissionBroker({
    store: fx.store,
    publisher: createEventPublisher(fx.store, bus),
    clock,
    asker,
    logger,
  });
  return new RunManager({
    store: fx.store,
    registry: new Map([[adapter.id, adapter]]),
    broker,
    transcripts: fx.transcripts,
    bus,
    logger,
    clock,
  });
}

const input = (adapter: AgentAdapter, over: Partial<StartRunInput> = {}): StartRunInput => ({
  taskId: fx.taskId,
  kind: 'implement',
  agentId: adapter.id,
  cwd: fx.worktree,
  mode: 'edit',
  prompt: 'do it',
  ...over,
});

const stored = () => fx.store.events.since(0, fx.taskId);
const types = (events: CoreEvent[]) => events.map((e) => e.type);
const outputs = (events: CoreEvent[]) =>
  events.filter((e) => e.type === 'run.output').map((e) => e.payload as AgentEvent);

describe('RunManager with the mock agent', () => {
  it('runs implement-ok: row, transcript, and events with increasing seq', async () => {
    const adapter = mockAdapter('implement-ok', scratch.path);
    const { runId, done } = manager(adapter).start(input(adapter));
    const outcome = await done;

    expect(outcome).toEqual({
      state: 'succeeded',
      stopReason: 'end_turn',
      finalText: 'Implementation complete.',
      error: undefined,
    });
    const run = fx.store.runs.get(runId);
    expect(run).toMatchObject({
      taskId: fx.taskId,
      kind: 'implement',
      agentId: 'mock',
      state: 'succeeded',
      stopReason: 'end_turn',
      finalText: 'Implementation complete.',
      costUsd: 0.0123,
    });
    expect(run?.sessionId).toMatch(/^mock-session-/);
    expect(run?.pid).toBeGreaterThan(0);
    expect(run?.startedAt).toBeTypeOf('number');
    expect(run?.endedAt).toBeGreaterThanOrEqual(run!.startedAt!);
    expect(run?.inputTokens).toBeUndefined();

    const events = stored();
    expect(types(events)[0]).toBe('run.started');
    expect(types(events).at(-1)).toBe('run.ended');
    expect(new Set(types(events))).toEqual(new Set(['run.started', 'run.output', 'run.ended']));
    expect(events.every((e) => e.runId === runId && e.taskId === fx.taskId)).toBe(true);
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(events.at(-1)?.payload).toMatchObject({ state: 'succeeded', stopReason: 'end_turn' });
    expect(outputs(events).map((e) => e.kind)).toEqual([
      'message',
      'tool_call',
      'tool_call',
      'usage',
      'message',
      'done',
    ]);
    // The bus saw exactly what was stored, in the same order.
    expect(seen).toEqual(events);

    const transcript = readTranscript(fx.repoPath, runId);
    expect(transcript.filter((r) => r.dir === 'in')).toMatchObject([
      { data: { kind: 'prompt', text: 'do it' } },
    ]);
    expect(transcript.some((r) => (r.data as { kind?: string }).kind === 'done')).toBe(true);
    expect(transcript.some((r) => (r.data as { kind?: string }).kind === 'stderr')).toBe(true);
    expect(transcript.at(-1)).toMatchObject({ data: { kind: 'run_end', state: 'succeeded' } });
    expect(existsSync(path.join(fx.worktree, 'src', 'mock-output.txt'))).toBe(true);
  });

  it('records modelRequested, modelSource and the actual model after open', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const { runId, done } = manager(adapter).start(
      input(adapter, { model: 'b/y', modelSource: 'auto' }),
    );
    await done;
    const run = fx.store.runs.get(runId);
    expect(run).toMatchObject({
      modelRequested: 'b/y',
      model: 'b/y',
      modelSource: 'auto',
    });
    const started = stored().find((e) => e.type === 'run.started');
    expect(started?.payload).toMatchObject({
      model: 'b/y',
      modelSource: 'auto',
    });
  });

  it('a model_changed event updates runs.model, keeps modelRequested and emits run.model_changed', async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ switchModel: 'b/y' }, { say: 'switched' }]] },
      scratch.path,
    );
    const { runId, done } = manager(adapter).start(
      input(adapter, { model: 'a/x', modelSource: 'auto' }),
    );
    await done;
    const run = fx.store.runs.get(runId);
    expect(run?.model).toBe('b/y');
    expect(run?.modelRequested).toBe('a/x');
    const modelChanged = stored().find((e) => e.type === 'run.model_changed');
    expect(modelChanged).toBeDefined();
    expect(modelChanged?.payload).toMatchObject({
      from: 'a/x',
      to: 'b/y',
      reason: 'agent',
    });
  });

  it('run.started carries oldModel null when the previous run used the agent default', async () => {
    const adapter = mockAdapter({ prompts: [[{ say: 'first' }], [{ say: 'second' }]] }, scratch.path);
    const m = manager(adapter);
    const run1 = m.start(input(adapter, {}));
    await run1.done;

    const run2 = m.start(input(adapter, { fallbackFrom: run1.runId, model: 'm2', modelSource: 'auto' }));
    await run2.done;

    const started = stored().filter((e) => e.type === 'run.started');
    const secondStart = started.find((e) => e.runId === run2.runId);
    expect(secondStart?.payload).toHaveProperty('oldModel', null);
  });

  it("ModelSelectionError ends the run failed with error.kind 'model'", async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], fuzzyModels: { 'b/y': 'b/y-2' }, prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const { runId, done } = manager(adapter).start(
      input(adapter, { model: 'b/y', modelSource: 'auto' }),
    );
    const outcome = await done;
    expect(outcome.state).toBe('failed');
    expect(outcome.error).toMatchObject({
      kind: 'model',
      detail: { reason: 'model_mismatch', requested: 'b/y', actual: 'b/y-2' },
    });
    expect(fx.store.runs.get(runId)?.state).toBe('failed');
  });

  it("no model requested: runs.model is the session's current model or null", async () => {
    const adapter = mockAdapter(
      { models: ['a/x', 'b/y'], prompts: [[{ say: 'ok' }]] },
      scratch.path,
    );
    const { runId, done } = manager(adapter).start(input(adapter));
    await done;
    expect(fx.store.runs.get(runId)?.model).toBe('a/x');
  });

  it('moves the run through starting and running as the session opens', async () => {
    const adapter = new ScriptedAdapter({ gateStart: true });
    const { runId, done } = manager(adapter).start(input(adapter));
    await vi.waitFor(() => expect(fx.store.runs.get(runId)?.state).toBe('starting'));
    adapter.openStart();
    await vi.waitFor(() => expect(fx.store.runs.get(runId)?.state).toBe('running'));
    expect(fx.store.runs.get(runId)).toMatchObject({ sessionId: 'scripted-session', pid: 4242 });
    adapter.end();
    expect((await done).state).toBe('failed');
  });

  it('stores no pid for a session that has no process yet (headless) until onProcess reports one', async () => {
    const adapter = new ScriptedAdapter({ pid: 0 });
    const { runId, done } = manager(adapter).start(input(adapter));
    await vi.waitFor(() => expect(fx.store.runs.get(runId)?.state).toBe('running'));
    expect(fx.store.runs.get(runId)?.pid ?? null).toBeNull();
    adapter.hooks?.onProcess?.(777);
    expect(fx.store.runs.get(runId)?.pid).toBe(777);
    adapter.end();
    await done;
  });

  describe('permissions', () => {
    it('asks the user for an agent permission request and records decided_by user', async () => {
      asker.mockResolvedValue('allow');
      const adapter = mockAdapter('permission', scratch.path);
      const { runId, done } = manager(adapter).start(input(adapter));
      expect((await done).state).toBe('succeeded');

      expect(existsSync(path.join(fx.worktree, 'src', 'guarded.txt'))).toBe(true);
      const [row] = fx.store.permissions.listByTask(fx.taskId);
      expect(row).toMatchObject({
        runId,
        tool: 'Write src/guarded.txt',
        decision: 'allow_once',
        decidedBy: 'user',
      });
      const events = stored();
      expect(types(events)).toEqual(expect.arrayContaining(['permission.requested', 'permission.resolved']));
      expect(outputs(events).some((e) => e.kind === 'permission_request')).toBe(true);
      const order = types(events);
      expect(order.indexOf('permission.requested')).toBeLessThan(order.indexOf('permission.resolved'));
    });

    it('rejects the same request by policy in a read_only run, without asking', async () => {
      const adapter = mockAdapter('permission', scratch.path);
      const { done } = manager(adapter).start(input(adapter, { mode: 'read_only' }));
      expect((await done).state).toBe('succeeded');
      expect(asker).not.toHaveBeenCalled();
      expect(existsSync(path.join(fx.worktree, 'src', 'guarded.txt'))).toBe(false);
      expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({
        decision: 'reject',
        decidedBy: 'policy',
      });
    });

    it('denies a deny-list terminal command by policy', async () => {
      const adapter = mockAdapter(
        { prompts: [[{ terminal: { command: 'git', args: ['push', 'origin', 'main'] } }]] },
        scratch.path,
      );
      const { runId, done } = manager(adapter).start(input(adapter));
      const outcome = await done;
      // The agent's terminal/create fails, which this scenario does not handle: the turn errors out.
      expect(outcome.state).toBe('failed');
      expect(asker).not.toHaveBeenCalled();
      expect(fx.store.permissions.listByTask(fx.taskId)).toMatchObject([
        {
          runId,
          tool: 'terminal',
          decision: 'reject',
          decidedBy: 'policy',
          detail: { command: 'git push origin main' },
        },
      ]);
    });

    it('asks about an ordinary terminal command and runs it when allowed', async () => {
      asker.mockResolvedValue('allow');
      const adapter = mockAdapter(
        { prompts: [[{ terminal: { command: process.execPath, args: ['-e', '0'] } }, { say: 'ran' }]] },
        scratch.path,
      );
      const { done } = manager(adapter).start(input(adapter));
      expect(await done).toMatchObject({ state: 'succeeded', finalText: 'ran' });
      expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({
        tool: 'terminal',
        decision: 'allow_once',
        decidedBy: 'user',
      });
    });
  });

  it('timeout: idle timeout marks the run timed_out', async () => {
    const adapter = mockAdapter('hang', scratch.path, { cancelGraceMs: 5000 });
    const { runId, done } = manager(adapter).start(input(adapter, { timeouts: { idleTimeoutMs: 300 } }));
    const outcome = await done;
    expect(outcome).toMatchObject({
      state: 'timed_out',
      stopReason: 'error',
      error: { kind: 'timeout', detail: { timeout: 'idle', timeoutMs: 300, killed: false } },
    });
    expect(fx.store.runs.get(runId)).toMatchObject({ state: 'timed_out', stopReason: 'error' });
    expect(stored().at(-1)).toMatchObject({
      type: 'run.ended',
      payload: { state: 'timed_out', error: { kind: 'timeout' } },
    });
  });

  it('crash: an agent that dies marks the run failed with the exit code', async () => {
    const adapter = mockAdapter('crash', scratch.path);
    const { runId, done } = manager(adapter).start(input(adapter));
    const outcome = await done;
    expect(outcome.state).toBe('failed');
    expect(outcome.error).toMatchObject({ kind: 'crash', detail: { exitCode: 3 } });
    expect(fx.store.runs.get(runId)).toMatchObject({ state: 'failed' });
    expect(stored().at(-1)).toMatchObject({ type: 'run.ended', payload: { state: 'failed' } });
  });

  it('auth: a missing login is reported as an auth error', async () => {
    const adapter = mockAdapter('core:auth-fails', scratch.path);
    const outcome = await manager(adapter).start(input(adapter)).done;
    expect(outcome).toMatchObject({ state: 'failed', error: { kind: 'auth' } });
  });

  it('cancel: stops a running agent and ends the run cancelled', async () => {
    const adapter = mockAdapter('hang', scratch.path, { cancelGraceMs: 5000 });
    const rm = manager(adapter);
    const { runId, done } = rm.start(input(adapter));
    await vi.waitFor(() => expect(outputs(stored()).length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(rm.isActive(runId)).toBe(true);
    await rm.cancel(runId);
    expect(await done).toMatchObject({ state: 'cancelled', stopReason: 'cancelled' });
    expect(fx.store.runs.get(runId)?.state).toBe('cancelled');
    expect(rm.isActive(runId)).toBe(false);
    await rm.cancel(runId);
  });

  const BAN =
    '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal…';

  it('an agy turn with only a service message fails as unavailable', async () => {
    const adapter = mockAdapter({ prompts: [[{ say: BAN }]] }, scratch.path, { id: 'agy' });
    const { runId, done } = manager(adapter).start(input(adapter));
    const outcome = await done;

    expect(outcome).toMatchObject({
      state: 'failed',
      stopReason: `service_message: ${BAN}`,
      error: { kind: 'unavailable', message: 'service_message', detail: { text: BAN } },
    });
    expect(fx.store.runs.get(runId)).toMatchObject({
      state: 'failed',
      stopReason: `service_message: ${BAN}`,
    });
    expect(stored().at(-1)?.payload).toMatchObject({
      state: 'failed',
      stopReason: `service_message: ${BAN}`,
      error: { kind: 'unavailable', message: 'service_message' },
    });
  });

  it('the same text after a tool call stays succeeded', async () => {
    const adapter = mockAdapter(
      { prompts: [[{ tool: { title: 'Read file', status: 'completed' } }, { say: BAN }]] },
      scratch.path,
      { id: 'agy' },
    );
    const outcome = await manager(adapter).start(input(adapter)).done;
    expect(outcome).toMatchObject({ state: 'succeeded', stopReason: 'end_turn' });
  });

  it('the same text from an agent without a detector stays succeeded', async () => {
    const adapter = mockAdapter({ prompts: [[{ say: BAN }]] }, scratch.path);
    const outcome = await manager(adapter).start(input(adapter)).done;
    expect(outcome).toMatchObject({ state: 'succeeded', stopReason: 'end_turn' });
  });

  it('an unknown agent fails the run instead of throwing', async () => {
    const adapter = new ScriptedAdapter();
    const rm = manager(adapter);
    const { runId, done } = rm.start({ ...input(adapter), agentId: 'nope' });
    expect(await done).toMatchObject({
      state: 'failed',
      error: { kind: 'other', message: 'unknown_agent' },
    });
    expect(fx.store.runs.get(runId)?.state).toBe('failed');
    expect(types(stored())).toEqual(['run.started', 'run.ended']);
  });

  it('passes per-run timeouts to the adapter', async () => {
    const adapter = new ScriptedAdapter();
    const { done } = manager(adapter).start(
      input(adapter, { timeouts: { idleTimeoutMs: 5, hardTimeoutMs: 9 } }),
    );
    adapter.end();
    await done;
    expect(adapter.startOptions).toMatchObject({
      cwd: fx.worktree,
      mode: 'edit',
      timeouts: { idleTimeoutMs: 5, hardTimeoutMs: 9 },
    });
  });
});

describe('RunManager with a scripted adapter', () => {
  let clock: FakeClock;
  beforeEach(() => {
    clock = createFakeClock();
  });

  async function runScripted(script: (adapter: ScriptedAdapter) => Promise<void>) {
    const adapter = new ScriptedAdapter();
    const rm = manager(adapter, clock);
    const handle = rm.start(input(adapter));
    await script(adapter);
    return { adapter, rm, ...handle, outcome: await handle.done };
  }

  const msg = (text: string): AgentEvent => ({ kind: 'message', channel: 'answer', text });
  const finish = async (a: ScriptedAdapter, text = 'ok') => {
    await a.send({ kind: 'done', stopReason: 'end_turn', finalText: text });
    a.end();
  };

  it('coalesces message chunks per 50 ms window, preserving order around other events', async () => {
    const tool: AgentEvent = { kind: 'tool_call', id: 't1', title: 'Edit', status: 'running' };
    const { outcome } = await runScripted(async (a) => {
      await a.send(msg('Hel'));
      clock.advance(20);
      await a.send(msg('lo'));
      clock.advance(40);
      await a.send(msg(' wor'));
      await a.send(msg('ld'));
      await a.send(tool);
      await a.send(msg('tail'));
      await finish(a, 'Hello world');
    });
    expect(outcome.state).toBe('succeeded');
    expect(outputs(stored())).toEqual([
      msg('Hello'),
      msg(' world'),
      tool,
      msg('tail'),
      { kind: 'done', stopReason: 'end_turn', finalText: 'Hello world' },
    ]);
  });

  it('still records every raw chunk in the transcript', async () => {
    const { runId } = await runScripted(async (a) => {
      await a.send(msg('a'));
      await a.send(msg('b'));
      await finish(a, 'ab');
    });
    const chunks = readTranscript(fx.repoPath, runId)
      .map((r) => r.data as AgentEvent)
      .filter((e) => e.kind === 'message');
    expect(chunks).toEqual([msg('a'), msg('b')]);
  });

  it('keeps the latest cumulative cost, never a sum', async () => {
    const { runId } = await runScripted(async (a) => {
      await a.send({ kind: 'usage', costUsd: 0.1, inputTokens: 100, outputTokens: 10 });
      await a.send({ kind: 'usage', costUsd: 0.3 });
      await finish(a);
    });
    expect(fx.store.runs.get(runId)).toMatchObject({ costUsd: 0.3, inputTokens: 100, outputTokens: 10 });
  });

  it('redacts secrets in stored events and the final text', async () => {
    const secret = `sk-ant-api03-${'a1B2'.repeat(10)}`;
    const { runId, outcome } = await runScripted(async (a) => {
      await a.send(msg(`key ${secret}`));
      await finish(a, `done ${secret}`);
    });
    expect(outcome.finalText).toContain(secret);
    expect(fx.store.runs.get(runId)?.finalText).not.toContain(secret);
    expect(JSON.stringify(stored())).not.toContain(secret);
    expect(JSON.stringify(readTranscript(fx.repoPath, runId))).not.toContain(secret);
  });

  it('emits on the bus only after the transaction committed', async () => {
    const inTransaction: boolean[] = [];
    const adapter = new ScriptedAdapter();
    const bus = createEventBus();
    bus.on('*', () => inTransaction.push(fx.store.db.sqlite.isTransaction));
    const logger = createTestLogger();
    const rm = new RunManager({
      store: fx.store,
      registry: new Map([[adapter.id, adapter]]),
      broker: createPermissionBroker({
        store: fx.store,
        publisher: createEventPublisher(fx.store, bus),
        clock,
        asker,
        logger,
      }),
      transcripts: fx.transcripts,
      bus,
      logger,
      clock,
    });
    const { done } = rm.start(input(adapter));
    await finish(adapter);
    await done;
    expect(inTransaction.length).toBeGreaterThanOrEqual(3);
    expect(inTransaction.every((t) => t === false)).toBe(true);
  });

  it('a throwing agent iterator fails the run and keeps partial text', async () => {
    const { outcome, runId } = await runScripted(async (a) => {
      await a.send(msg('partial'));
      a.fail(new AgentCrashedError(1, null, ['boom']));
    });
    expect(outcome).toMatchObject({
      state: 'failed',
      finalText: 'partial',
      error: { kind: 'crash', detail: { stderrTail: ['boom'] } },
    });
    expect(fx.store.runs.get(runId)).toMatchObject({ state: 'failed', finalText: 'partial' });
    expect(outputs(stored())).toEqual([msg('partial')]);
  });

  it('an iterator that ends without done fails the run', async () => {
    const { outcome } = await runScripted(async (a) => a.end());
    expect(outcome).toMatchObject({ state: 'failed', error: { kind: 'other' } });
  });

  it.each(['max_tokens', 'refusal', 'error'] as const)(
    'stop reason %s is a failed run',
    async (stopReason) => {
      const { outcome, runId } = await runScripted(async (a) => {
        await a.send({ kind: 'done', stopReason, finalText: 'x' });
        a.end();
      });
      expect(outcome).toMatchObject({ state: 'failed', stopReason, finalText: 'x' });
      expect(fx.store.runs.get(runId)?.stopReason).toBe(stopReason);
    },
  );

  describe('follow-up prompt', () => {
    async function runWithFollowUp(
      followUp: StartRunInput['followUp'],
      script: (adapter: ScriptedAdapter) => Promise<void>,
    ) {
      const adapter = new ScriptedAdapter();
      const rm = manager(adapter, clock);
      const handle = rm.start(input(adapter, { followUp }));
      await script(adapter);
      return { adapter, ...handle, outcome: await handle.done };
    }
    const needsJson = (finalText: string) => (finalText.includes('{') ? undefined : 'reply with the JSON');

    it('sends one follow-up in the same session when the turn ends without what the caller needs', async () => {
      const { adapter, runId, outcome } = await runWithFollowUp(needsJson, async (a) => {
        await finish(a, '');
        await a.send(msg('{"ok":true}'));
        await finish(a, '{"ok":true}');
      });
      expect(adapter.prompts).toEqual(['do it', 'reply with the JSON']);
      expect(outcome).toMatchObject({ state: 'succeeded', stopReason: 'end_turn', finalText: '{"ok":true}' });
      expect(adapter.closed).toEqual(['closed']);
      const prompts = readTranscript(fx.repoPath, runId)
        .filter((r) => r.dir === 'in')
        .map((r) => (r.data as { text?: string }).text);
      expect(prompts).toEqual(['do it', 'reply with the JSON']);
    });

    it('sends no follow-up when the turn already has what the caller needs', async () => {
      const { adapter, outcome } = await runWithFollowUp(needsJson, async (a) => finish(a, '{"ok":true}'));
      expect(adapter.prompts).toEqual(['do it']);
      expect(outcome.finalText).toBe('{"ok":true}');
    });

    it('sends at most one follow-up', async () => {
      const { adapter, outcome } = await runWithFollowUp(needsJson, async (a) => {
        await finish(a, '');
        await finish(a, 'still nothing');
      });
      expect(adapter.prompts).toHaveLength(2);
      expect(outcome).toMatchObject({ state: 'succeeded', finalText: 'still nothing' });
    });

    it('sends no follow-up after a turn that did not end normally', async () => {
      const { adapter, outcome } = await runWithFollowUp(needsJson, async (a) => {
        await a.send({ kind: 'done', stopReason: 'max_tokens', finalText: '' });
        a.end();
      });
      expect(adapter.prompts).toEqual(['do it']);
      expect(outcome.stopReason).toBe('max_tokens');
    });
  });

  it('closes the session on every path', async () => {
    const { adapter } = await runScripted(async (a) => finish(a));
    expect(adapter.closed).toEqual(['closed']);
  });

  it('cancel before the session is open ends the run cancelled without prompting', async () => {
    const adapter = new ScriptedAdapter({ gateStart: true });
    const rm = manager(adapter, clock);
    const { runId, done } = rm.start(input(adapter));
    await vi.waitFor(() => expect(adapter.hooks).toBeDefined());
    const cancelled = rm.cancel(runId);
    adapter.openStart();
    await cancelled;
    expect(await done).toMatchObject({ state: 'cancelled', stopReason: 'cancelled' });
    expect(adapter.closed).toEqual(['closed']);
    expect(outputs(stored())).toEqual([]);
  });

  it('forwards effective permissionMode from broker defaultMode: read_only even for edit runs', async () => {
    const adapter = new ScriptedAdapter();
    const bus = createEventBus();
    const logger = createTestLogger();
    const broker = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock,
      asker,
      logger,
      defaultMode: 'read_only',
    });
    const rm = new RunManager({
      store: fx.store,
      registry: new Map([[adapter.id, adapter]]),
      broker,
      transcripts: fx.transcripts,
      bus,
      logger,
      clock,
    });
    const { done } = rm.start(input(adapter, { mode: 'edit' }));
    await finish(adapter);
    await done;
    expect(adapter.startOptions?.permissionMode).toBe('read_only');
  });

  it('maps mode_unavailable from startSession to failed unavailable outcome', async () => {
    const adapter = mockAdapter(
      { prompts: [[{ say: 'ok' }]] },
      scratch.path,
      { sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' } },
    );
    const outcome = await manager(adapter, clock).start(input(adapter)).done;
    expect(outcome).toMatchObject({
      state: 'failed',
      error: { kind: 'unavailable', message: 'mode_unavailable' },
    });
  });
});
