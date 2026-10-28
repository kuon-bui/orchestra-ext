import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RawClient, makeTmpDir } from './helpers/raw-client.ts';
import type { RpcError } from './helpers/raw-client.ts';

vi.setConfig({ testTimeout: 20_000 });

let tmp: ReturnType<typeof makeTmpDir>;
const clients: RawClient[] = [];

function spawnAgent(scenario: string | object): RawClient {
  const c = RawClient.spawn(scenario, { tmpDir: tmp.dir });
  clients.push(c);
  return c;
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

beforeEach(() => {
  tmp = makeTmpDir();
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    c.kill();
    await c.exited;
  }
  tmp.cleanup();
});

describe('implement-ok scenario', () => {
  it('runs initialize -> session/new -> session/prompt and emits the scripted updates', async () => {
    const c = spawnAgent('implement-ok');
    const init = await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    expect(init).toMatchObject({
      protocolVersion: 1,
      authMethods: [],
      agentInfo: { name: 'orchestra-mock-agent' },
    });

    const { sessionId } = await c.request('session/new', { cwd: tmp.dir, mcpServers: [] });
    expect(sessionId).toEqual(expect.any(String));

    const res = await c.prompt(sessionId as string);
    expect(res.stopReason).toBe('end_turn');

    expect(c.updates().map((u) => u.sessionUpdate)).toEqual([
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'usage_update',
      'agent_message_chunk',
    ]);
    const [, toolCall, toolUpdate, usage, answer] = c.updates();
    expect(toolCall).toMatchObject({ title: 'Write src/mock-output.txt', status: 'in_progress' });
    expect(toolUpdate).toMatchObject({
      toolCallId: (toolCall as { toolCallId: string }).toolCallId,
      status: 'completed',
    });
    expect(usage).toMatchObject({ used: 1500, size: 200_000, cost: { amount: 0.0123, currency: 'USD' } });
    expect(answer).toMatchObject({ content: { type: 'text', text: 'Implementation complete.' } });
    for (const n of c.notifications) expect(n.params.sessionId).toBe(sessionId);

    expect(readFileSync(path.join(tmp.dir, 'src', 'mock-output.txt'), 'utf8')).toBe(
      'hello from mock-agent\n',
    );
    expect(readJson(path.join(tmp.dir, 'ORCHESTRA_RESULT.json'))).toMatchObject({ status: 'done' });
  });

  it('logs every received request to stderr as JSON lines', async () => {
    const c = spawnAgent('implement-ok');
    const sessionId = await c.open(tmp.dir);
    await c.prompt(sessionId);
    const received = c
      .stderrJson()
      .filter((l) => l.dir === 'in')
      .map((l) => l.method);
    expect(received).toEqual(['initialize', 'session/new', 'session/prompt']);
  });

  it('exits when the client closes stdin', async () => {
    const c = spawnAgent('hang');
    await c.open(tmp.dir);
    c.child.stdin!.end();
    expect((await c.exited).code).toBe(0);
  });
});

describe('terminal behaviours', () => {
  it('crash scenario terminates the process mid-prompt with the scripted exit code', async () => {
    const c = spawnAgent('crash');
    const sessionId = await c.open(tmp.dir);
    void c.prompt(sessionId).catch(() => {});
    expect(await c.exited).toEqual({ code: 3, signal: null });
    expect(c.updates()).toHaveLength(1);
  });

  it('hang never answers the prompt, and session/cancel ends it with stopReason cancelled', async () => {
    const c = spawnAgent('hang');
    const sessionId = await c.open(tmp.dir);
    let answered = false;
    const prompt = c.prompt(sessionId).then((r) => {
      answered = true;
      return r;
    });
    await c.waitForUpdate((u) => u.sessionUpdate === 'agent_message_chunk');
    await new Promise((r) => setTimeout(r, 100));
    expect(answered).toBe(false);

    c.notify('session/cancel', { sessionId });
    expect((await prompt).stopReason).toBe('cancelled');
    expect(c.stderrJson().some((l) => l.method === 'session/cancel')).toBe(true);
  });

  it('ignoreCancel keeps a hanging prompt unanswered after session/cancel', async () => {
    const c = spawnAgent({ ignoreCancel: true, prompts: [[{ hang: true }]] });
    const sessionId = await c.open(tmp.dir);
    let answered = false;
    void c.prompt(sessionId).then(() => (answered = true));
    c.notify('session/cancel', { sessionId });
    await new Promise((r) => setTimeout(r, 300));
    expect(answered).toBe(false);
    expect(c.stderrJson().some((l) => l.method === 'session/cancel')).toBe(true);
  });

  it('cancel interrupts a sleep', async () => {
    const c = spawnAgent({ prompts: [[{ sleep: 60_000 }]] });
    const sessionId = await c.open(tmp.dir);
    const prompt = c.prompt(sessionId);
    c.notify('session/cancel', { sessionId });
    expect((await prompt).stopReason).toBe('cancelled');
  });

  it.each(['end_turn', 'refusal', 'max_tokens'])(
    'stop step ends the turn with %s and skips later steps',
    async (reason) => {
      const c = spawnAgent({ prompts: [[{ say: 'a' }, { stop: reason }, { say: 'never' }]] });
      const sessionId = await c.open(tmp.dir);
      expect((await c.prompt(sessionId)).stopReason).toBe(reason);
      expect(c.updates()).toHaveLength(1);
    },
  );
});

describe('client-served steps', () => {
  it('writeFile via acp calls fs/write_text_file with an absolute path', async () => {
    const c = spawnAgent({
      prompts: [
        [{ writeFile: { path: 'out/a.txt', content: 'x', via: 'acp' } }, { readFile: { path: 'out/a.txt' } }],
      ],
    });
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    c.on('fs/write_text_file', (p) => calls.push({ method: 'write', params: p }));
    c.on('fs/read_text_file', (p) => {
      calls.push({ method: 'read', params: p });
      return { content: 'file body' };
    });
    const sessionId = await c.open(tmp.dir);
    expect((await c.prompt(sessionId)).stopReason).toBe('end_turn');
    const abs = path.resolve(tmp.dir, 'out/a.txt');
    expect(calls).toEqual([
      { method: 'write', params: { sessionId, path: abs, content: 'x' } },
      { method: 'read', params: { sessionId, path: abs } },
    ]);
    expect(existsSync(abs)).toBe(false);
    expect(c.stderrJson()).toContainEqual({ dir: 'step', step: 'readFile', path: abs, length: 9 });
  });

  it('a client error on a step fails the prompt request', async () => {
    const c = spawnAgent({ prompts: [[{ readFile: { path: 'missing.txt' } }]] });
    const sessionId = await c.open(tmp.dir);
    await expect(c.prompt(sessionId)).rejects.toMatchObject({ code: expect.any(Number) });
  });

  it('terminal step creates a terminal, waits for exit and releases it', async () => {
    const c = spawnAgent({ prompts: [[{ terminal: { command: 'node', args: ['-v'] } }]] });
    const seen: string[] = [];
    c.on('terminal/create', (p) => {
      seen.push(`create ${p.command} ${(p.args as string[]).join(' ')}`);
      return { terminalId: 't1' };
    });
    c.on('terminal/wait_for_exit', () => (seen.push('wait'), { exitCode: 0 }));
    c.on('terminal/release', () => seen.push('release'));
    const sessionId = await c.open(tmp.dir);
    expect((await c.prompt(sessionId)).stopReason).toBe('end_turn');
    expect(seen).toEqual(['create node -v', 'wait', 'release']);
  });

  it('permission step offers allow/reject by default and continues after allow', async () => {
    const c = spawnAgent('permission');
    let request: Record<string, unknown> = {};
    c.on('session/request_permission', (p) => {
      request = p;
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    });
    const sessionId = await c.open(tmp.dir);
    expect((await c.prompt(sessionId)).stopReason).toBe('end_turn');
    expect(request.options).toEqual([
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ]);
    expect(request.toolCall).toMatchObject({ title: 'Write src/guarded.txt' });
    expect(existsSync(path.join(tmp.dir, 'src', 'guarded.txt'))).toBe(true);
    expect(c.updates().at(-1)).toMatchObject({ content: { text: 'Permission granted, file written.' } });
    expect(c.stderrJson()).toContainEqual(
      expect.objectContaining({
        step: 'permission',
        rejected: false,
        outcome: { outcome: 'selected', optionId: 'allow' },
      }),
    );
  });

  it.each([
    ['reject', { outcome: 'selected', optionId: 'reject' }],
    ['cancelled', { outcome: 'cancelled' }],
  ])(
    'permission %s with onReject=stop ends the turn without running the remaining steps',
    async (_n, outcome) => {
      const c = spawnAgent('permission');
      c.on('session/request_permission', () => ({ outcome }));
      const sessionId = await c.open(tmp.dir);
      expect((await c.prompt(sessionId)).stopReason).toBe('end_turn');
      expect(existsSync(path.join(tmp.dir, 'src', 'guarded.txt'))).toBe(false);
      expect(c.updates()).toHaveLength(1);
      expect(c.stderrJson()).toContainEqual(expect.objectContaining({ step: 'permission', rejected: true }));
    },
  );

  it('permission reject with the default onReject=continue keeps going', async () => {
    const c = spawnAgent({
      prompts: [
        [
          { permission: { tool: 't', options: [{ optionId: 'no', name: 'No', kind: 'reject_always' }] } },
          { say: 'after' },
        ],
      ],
    });
    c.on('session/request_permission', () => ({ outcome: { outcome: 'selected', optionId: 'no' } }));
    const sessionId = await c.open(tmp.dir);
    expect((await c.prompt(sessionId)).stopReason).toBe('end_turn');
    expect(c.updates()).toHaveLength(1);
  });
});

describe('result delivery and prompt lists', () => {
  it('resultInText emits the JSON as a fenced json block', async () => {
    const c = spawnAgent({ prompts: [[{ resultInText: { verdict: 'approve' } }]] });
    const sessionId = await c.open(tmp.dir);
    await c.prompt(sessionId);
    expect(c.updates()[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { text: '```json\n{\n  "verdict": "approve"\n}\n```' },
    });
    expect(existsSync(path.join(tmp.dir, 'ORCHESTRA_RESULT.json'))).toBe(false);
  });

  it('uses one step list per successive prompt and reuses the last one', async () => {
    const c = spawnAgent({
      prompts: [[{ say: 'first' }], [{ say: 'second' }, { stop: 'refusal' }]],
    });
    const sessionId = await c.open(tmp.dir);
    const texts: string[] = [];
    const stops: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      stops.push((await c.prompt(sessionId)).stopReason);
      texts.push((c.updates().at(-1) as { content: { text: string } }).content.text);
    }
    expect(texts).toEqual(['first', 'second', 'second']);
    expect(stops).toEqual(['end_turn', 'refusal', 'refusal']);
  });

  it('advances the prompt index across processes when ORCHESTRA_MOCK_STATE_FILE is set', async () => {
    const scenario = { prompts: [[{ say: 'first' }], [{ say: 'second' }], [{ say: 'third' }]] };
    const stateFile = path.join(tmp.dir, 'mock-state');
    const texts: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = RawClient.spawn(scenario, { tmpDir: tmp.dir, env: { ORCHESTRA_MOCK_STATE_FILE: stateFile } });
      clients.push(c);
      await c.prompt(await c.open(tmp.dir));
      texts.push((c.updates().at(-1) as { content: { text: string } }).content.text);
      c.kill();
      await c.exited;
    }
    expect(texts).toEqual(['first', 'second', 'third', 'third']);
    expect(readFileSync(stateFile, 'utf8')).toBe('4');
  });

  it('starts a fresh process at the first prompt when no state file is set', async () => {
    const scenario = { prompts: [[{ say: 'first' }], [{ say: 'second' }]] };
    for (let i = 0; i < 2; i++) {
      const c = spawnAgent(scenario);
      await c.prompt(await c.open(tmp.dir));
      expect((c.updates().at(-1) as { content: { text: string } }).content.text).toBe('first');
    }
  });

  it('say with channel thought emits agent_thought_chunk', async () => {
    const c = spawnAgent({ prompts: [[{ say: 'hmm', channel: 'thought' }]] });
    const sessionId = await c.open(tmp.dir);
    await c.prompt(sessionId);
    expect(c.updates()[0]).toMatchObject({ sessionUpdate: 'agent_thought_chunk', content: { text: 'hmm' } });
  });

  it('error fails the prompt request with the scripted JSON-RPC error', async () => {
    const c = spawnAgent({ prompts: [[{ error: { message: 'rate limit exceeded (429)', code: -32099 } }]] });
    const sessionId = await c.open(tmp.dir);
    await expect(c.prompt(sessionId)).rejects.toMatchObject({
      code: -32099,
      message: 'rate limit exceeded (429)',
    });
  });

  it('replaces {{subtaskKey}} with the key from the ORCHESTRA_TASK.md front matter', async () => {
    writeFileSync(
      path.join(tmp.dir, 'ORCHESTRA_TASK.md'),
      '---\nkind: implement\nsubtaskKey: S7\nround: 0\n---\n',
    );
    const c = spawnAgent({
      prompts: [
        [
          { writeFile: { path: 'src/{{subtaskKey}}.txt', content: 'key={{subtaskKey}}', via: 'direct' } },
          { say: 'did {{subtaskKey}}' },
        ],
      ],
    });
    await c.prompt(await c.open(tmp.dir));
    expect(readFileSync(path.join(tmp.dir, 'src', 'S7.txt'), 'utf8')).toBe('key=S7');
    expect(c.updates().at(-1)).toMatchObject({ content: { text: 'did S7' } });
  });

  it('rejects prompts for unknown sessions and unknown methods', async () => {
    const c = spawnAgent('implement-ok');
    await c.open(tmp.dir);
    await expect(c.prompt('nope')).rejects.toMatchObject({ code: -32602 });
    await expect(c.request('session/list', {})).rejects.toMatchObject({ code: -32601 });
  });
});

describe('authentication', () => {
  const scenario = { requireAuth: true, prompts: [[{ say: 'hi' }]] };

  it('advertises an auth method and refuses session/new until authenticate succeeds', async () => {
    const c = spawnAgent(scenario);
    const init = await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    expect(init.authMethods).toEqual([{ id: 'mock-login', name: 'Mock login' }]);

    const err = (await c
      .request('session/new', { cwd: tmp.dir, mcpServers: [] })
      .catch((e: RpcError) => e)) as RpcError;
    expect(err.code).toBe(-32000);

    await c.request('authenticate', { methodId: 'mock-login' });
    const { sessionId } = await c.request('session/new', { cwd: tmp.dir, mcpServers: [] });
    expect((await c.prompt(sessionId as string)).stopReason).toBe('end_turn');
  });

  it('authenticate fails when authFails is set', async () => {
    const c = spawnAgent({ ...scenario, authFails: true });
    await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    await expect(c.request('authenticate', { methodId: 'mock-login' })).rejects.toMatchObject({
      code: -32000,
    });
    await expect(c.request('session/new', { cwd: tmp.dir, mcpServers: [] })).rejects.toMatchObject({
      code: -32000,
    });
  });
});

describe('scenario loading', () => {
  it('exits with code 2 and a clear stderr message for an invalid scenario', async () => {
    const c = spawnAgent({ prompts: [[{ say: 'ok' }, { sleep: -1 }, { bogus: true }]] });
    expect((await c.exited).code).toBe(2);
    const fatal = c.stderrJson().find((l) => l.dir === 'fatal');
    expect(fatal?.error).toMatch(/prompts\[0\]\[1\]\.sleep/);
    expect(fatal?.error).toMatch(/prompts\[0\]\[2\]: expected exactly one of/);
  });

  it('exits with code 2 when the scenario file is missing or ORCHESTRA_MOCK_SCENARIO is unset', async () => {
    const missing = spawnAgent(path.join(tmp.dir, 'nope.json'));
    expect((await missing.exited).code).toBe(2);
    expect(missing.stderrJson()[0]?.error).toMatch(/cannot read scenario file/);

    const unset = RawClient.spawnWithoutScenario();
    clients.push(unset);
    expect((await unset.exited).code).toBe(2);
    expect(unset.stderrJson()[0]?.error).toMatch(
      /ORCHESTRA_MOCK_SCENARIO or ORCHESTRA_MOCK_SCENARIO_DIR is required/,
    );
  });
});
