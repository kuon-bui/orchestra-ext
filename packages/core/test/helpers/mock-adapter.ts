import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import type { AgentEvent } from '@orchestra/protocol';
import { AcpAdapter } from '../../src/agents/acp/acp-adapter.ts';
import type { AcpAdapterOptions } from '../../src/agents/acp/acp-adapter.ts';
import type { PermissionRequest, SessionHooks, TerminalRequest } from '../../src/agents/types.ts';

const CORE_SCENARIOS = fileURLToPath(new URL('../scenarios/', import.meta.url));

export type TempDir = { path: string; cleanup(): void };

export function makeTempDir(prefix = 'orchestra-acp-'): TempDir {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  return {
    path: dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

/**
 * `scenario`: `core:<name>` for packages/core/test/scenarios, a mock-agent scenario name, or an inline
 * object (written to `scratch`).
 */
export function mockAdapter(
  scenario: string | object,
  scratch: string,
  options: Partial<AcpAdapterOptions> = {},
): AcpAdapter {
  let file: string;
  if (typeof scenario === 'object') {
    file = path.join(scratch, `scenario-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(scenario));
  } else if (scenario.startsWith('core:')) {
    file = path.join(CORE_SCENARIOS, `${scenario.slice(5)}.json`);
  } else {
    file = scenarioPath(scenario);
  }
  return new AcpAdapter({
    id: 'mock',
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: { ORCHESTRA_MOCK_SCENARIO: file },
    ...options,
  });
}

export type RecordingHooks = SessionHooks & {
  permissions: PermissionRequest[];
  reads: string[];
  writes: string[];
  terminals: TerminalRequest[];
  stderr: string[];
  pids: number[];
};

/** Allows everything (permission: first option) unless overridden; records every call. */
export function recordingHooks(overrides: Partial<SessionHooks> = {}): RecordingHooks {
  const rec = {
    permissions: [] as PermissionRequest[],
    reads: [] as string[],
    writes: [] as string[],
    terminals: [] as TerminalRequest[],
    stderr: [] as string[],
    pids: [] as number[],
  };
  return {
    ...rec,
    async onPermission(req, signal) {
      rec.permissions.push(req);
      return overrides.onPermission
        ? overrides.onPermission(req, signal)
        : { optionId: req.options[0]?.optionId ?? 'none' };
    },
    onFsRead(p) {
      rec.reads.push(p);
      return overrides.onFsRead ? overrides.onFsRead(p) : 'allow';
    },
    onFsWrite(p) {
      rec.writes.push(p);
      return overrides.onFsWrite ? overrides.onFsWrite(p) : 'allow';
    },
    onTerminal(req) {
      rec.terminals.push(req);
      return overrides.onTerminal ? overrides.onTerminal(req) : 'allow';
    },
    onProcess: (pid) => rec.pids.push(pid),
    onStderr: (line) => rec.stderr.push(line),
  };
}

export async function collect(
  events: AsyncIterable<AgentEvent>,
): Promise<{ events: AgentEvent[]; error: unknown }> {
  const out: AgentEvent[] = [];
  try {
    for await (const e of events) out.push(e);
    return { events: out, error: undefined };
  } catch (error) {
    return { events: out, error };
  }
}

export async function waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}
