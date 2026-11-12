import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpSession } from './acp-session.ts';
import type { AgentProcess, ExitInfo } from './agent-process.ts';

function fakeSession(handlers: {
  loadConfigOptions: unknown[];
  onSetConfig: (params: { sessionId: string; configId: string; value: unknown }) => unknown;
}) {
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  let resolveEnded!: (info: ExitInfo) => void;
  const ended = new Promise<ExitInfo>((r) => {
    resolveEnded = r;
  });

  const agentConn = agent({ name: 'fake-agent' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'fake-agent', version: '0.0.0' },
      agentCapabilities: { loadSession: true },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.load, () => ({
      configOptions: handlers.loadConfigOptions as never,
    }))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
      handlers.onSetConfig(params as { sessionId: string; configId: string; value: unknown }) as never,
    )
    .connect(ndJsonStream(a2c.writable, c2a.readable));

  const proc = {
    pid: 4242,
    alive: true,
    ended,
    stdinWeb: () => c2a.writable,
    stdoutWeb: () => a2c.readable,
    stderrTail: () => [],
    kill: async () => {
      resolveEnded({ exitCode: 0, signal: null });
      return { exitCode: 0, signal: null };
    },
  } as unknown as AgentProcess;

  const session = new AcpSession(proc, {
    root: process.cwd(),
    idleTimeoutMs: 5_000,
    hardTimeoutMs: 10_000,
    cancelGraceMs: 1_000,
    startupTimeoutMs: 5_000,
    hooks: {
      onPermission: async () => ({ cancelled: true }),
      onFsRead: () => 'deny',
      onFsWrite: () => 'deny',
      onTerminal: () => 'deny',
    },
  });

  return {
    session,
    close: async () => {
      await session.close();
      agentConn.close();
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

describe('AcpSession.applyMode', () => {
  it('loadSession extracts category=mode option and applyMode preserves models for applyModel', async () => {
    let currentMode = 'agent';
    let currentModel = 'a/x';
    const buildOptions = () => [
      {
        id: 'approval_mode',
        category: 'mode',
        name: 'Mode',
        type: 'select',
        currentValue: currentMode,
        options: [
          { value: 'read-only', name: 'read-only' },
          { value: 'workspace-write', name: 'workspace-write' },
          { value: 'agent', name: 'agent' },
        ],
      },
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'a/x', name: 'a/x' },
          { value: 'b/y', name: 'b/y' },
        ],
      },
    ];
    const seenConfigIds: string[] = [];
    const fake = fakeSession({
      loadConfigOptions: buildOptions(),
      onSetConfig: ({ configId, value }) => {
        seenConfigIds.push(`${configId}=${String(value)}`);
        if (configId === 'approval_mode') currentMode = String(value);
        if (configId === 'model') currentModel = String(value);
        return { configOptions: buildOptions() };
      },
    });
    cleanups.push(fake.close);

    await fake.session.initialize();
    await fake.session.loadSession('sess-1', process.cwd(), []);
    await fake.session.applyMode('workspace-write');
    expect(fake.session.models).toEqual(['a/x', 'b/y']);
    await fake.session.applyModel('b/y');
    expect(fake.session.model).toBe('b/y');
    expect(seenConfigIds).toEqual(['approval_mode=workspace-write', 'model=b/y']);
  });

  it('rejects with OrchestraError(AgentUnavailable, mode_unavailable) on mismatch, RPC error, or missing option', async () => {
    const mismatchFake = fakeSession({
      loadConfigOptions: [{ id: 'mode', category: 'mode', currentValue: 'agent' }],
      onSetConfig: () => ({
        configOptions: [{ id: 'mode', category: 'mode', currentValue: 'agent' }],
      }),
    });
    cleanups.push(mismatchFake.close);
    await mismatchFake.session.initialize();
    await mismatchFake.session.loadSession('s-mismatch', process.cwd(), []);
    await expect(mismatchFake.session.applyMode('workspace-write')).rejects.toMatchObject({
      code: ErrorCodes.AgentUnavailable,
      message: 'mode_unavailable',
    });

    const errFake = fakeSession({
      loadConfigOptions: [{ id: 'mode', category: 'mode', currentValue: 'agent' }],
      onSetConfig: () => {
        throw new RequestError(-32603, 'mode rejected');
      },
    });
    cleanups.push(errFake.close);
    await errFake.session.initialize();
    await errFake.session.loadSession('s-err', process.cwd(), []);
    await expect(errFake.session.applyMode('read-only')).rejects.toBeInstanceOf(OrchestraError);

    const noOptFake = fakeSession({
      loadConfigOptions: [],
      onSetConfig: () => ({ configOptions: [] }),
    });
    cleanups.push(noOptFake.close);
    await noOptFake.session.initialize();
    await noOptFake.session.loadSession('s-none', process.cwd(), []);
    await expect(noOptFake.session.applyMode('read-only')).rejects.toMatchObject({
      code: ErrorCodes.AgentUnavailable,
      message: 'mode_unavailable',
    });
  });
});
