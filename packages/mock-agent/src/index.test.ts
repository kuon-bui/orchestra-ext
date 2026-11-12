import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockAgent } from './agent.ts';
import { MOCK_AGENT_NAME } from './index.ts';
import { parseScenario } from './scenario.ts';
import type { Scenario } from './scenario.ts';

async function connectPair(scenario: Scenario) {
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const updates: unknown[] = [];
  const agentConn = createMockAgent(scenario).connect(ndJsonStream(a2c.writable, c2a.readable));
  const clientConn = client({ name: 'test-client' })
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .connect(ndJsonStream(c2a.writable, a2c.readable));
  await clientConn.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });
  return {
    conn: clientConn,
    updates,
    close: async () => {
      clientConn.close();
      agentConn.close();
    },
  };
}

describe('@orchestra/mock-agent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports its agent name', () => {
    expect(MOCK_AGENT_NAME).toBe('orchestra-mock-agent');
  });

  it('parses scenario with models, failModels, fuzzyModels, groupModels and switchModel step', () => {
    const raw = {
      models: ['cx/gpt-6-luna', 'ds/deepseek-v4-flash'],
      failModels: ['ds/error'],
      fuzzyModels: { 'ds/x': 'ds/x-fuzzy' },
      groupModels: true,
      prompts: [
        [
          { switchModel: 'ds/deepseek-v4-flash' },
          { say: 'switched' },
        ],
      ],
    };
    const parsed = parseScenario(raw);
    expect(parsed.models).toEqual(['cx/gpt-6-luna', 'ds/deepseek-v4-flash']);
    expect(parsed.failModels).toEqual(['ds/error']);
    expect(parsed.fuzzyModels).toEqual({ 'ds/x': 'ds/x-fuzzy' });
    expect(parsed.groupModels).toBe(true);
    expect(parsed.prompts[0]?.[0]).toEqual({ switchModel: 'ds/deepseek-v4-flash' });
  });

  it('parses writeFile with optional onDeny', () => {
    const parsed = parseScenario({
      prompts: [[{ writeFile: { path: 'a.txt', content: 'x', via: 'acp', onDeny: 'continue' } }]],
    });
    expect(parsed.prompts[0]?.[0]).toEqual({
      writeFile: { path: 'a.txt', content: 'x', via: 'acp', onDeny: 'continue' },
    });
  });

  it('parses scenario with modes, defaultMode, failModes, and fuzzyModes', () => {
    const parsed = parseScenario({
      modes: ['read-only', 'workspace-write', 'agent'],
      defaultMode: 'agent',
      failModes: ['read-only'],
      fuzzyModes: { 'workspace-write': 'agent' },
      prompts: [[{ say: 'ok' }]],
    });
    expect(parsed).toMatchObject({
      modes: ['read-only', 'workspace-write', 'agent'],
      defaultMode: 'agent',
      failModes: ['read-only'],
      fuzzyModes: { 'workspace-write': 'agent' },
    });
  });

  it('advertises both mode and model configOptions on session/new and preserves both across set_config_option', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const pair = await connectPair(
      parseScenario({
        modes: ['read-only', 'workspace-write', 'agent'],
        defaultMode: 'agent',
        models: ['a/x', 'b/y'],
        prompts: [[{ say: 'ok' }]],
      }),
    );
    try {
      const created = (await pair.conn.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
      })) as { sessionId: string; configOptions?: Array<Record<string, unknown>> };
      expect(created.configOptions).toEqual([
        expect.objectContaining({ id: 'mode', category: 'mode', currentValue: 'agent' }),
        expect.objectContaining({ id: 'model', category: 'model', currentValue: 'a/x' }),
      ]);

      const modeRes = (await pair.conn.agent.request(methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'mode',
        value: 'workspace-write',
      })) as { configOptions?: Array<Record<string, unknown>> };
      expect(modeRes.configOptions).toEqual([
        expect.objectContaining({ id: 'mode', category: 'mode', currentValue: 'workspace-write' }),
        expect.objectContaining({ id: 'model', category: 'model', currentValue: 'a/x' }),
      ]);
      expect(pair.updates.at(-1)).toEqual({
        sessionUpdate: 'config_option_update',
        configOptions: modeRes.configOptions,
      });

      const modelRes = (await pair.conn.agent.request(methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'model',
        value: 'b/y',
      })) as { configOptions?: Array<Record<string, unknown>> };
      expect(modelRes.configOptions).toEqual([
        expect.objectContaining({ id: 'mode', category: 'mode', currentValue: 'workspace-write' }),
        expect.objectContaining({ id: 'model', category: 'model', currentValue: 'b/y' }),
      ]);
    } finally {
      await pair.close();
    }
  });

  it('simulates failModes (-32603) and fuzzyModes on set_config_option', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const pair = await connectPair(
      parseScenario({
        modes: ['read-only', 'workspace-write', 'agent'],
        defaultMode: 'agent',
        failModes: ['read-only'],
        fuzzyModes: { 'workspace-write': 'agent' },
        prompts: [[{ say: 'ok' }]],
      }),
    );
    try {
      const { sessionId } = await pair.conn.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
      });
      await expect(
        pair.conn.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'mode',
          value: 'read-only',
        }),
      ).rejects.toMatchObject({ code: -32603 });

      const fuzzyRes = (await pair.conn.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: 'mode',
        value: 'workspace-write',
      })) as { configOptions?: Array<Record<string, unknown>> };
      expect(fuzzyRes.configOptions).toEqual([
        expect.objectContaining({ id: 'mode', category: 'mode', currentValue: 'agent' }),
      ]);
    } finally {
      await pair.close();
    }
  });
});

