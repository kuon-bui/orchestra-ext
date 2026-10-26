import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOCK_AGENT_MAIN, scenarioPath } from '../../src/index.ts';

type Json = Record<string, unknown>;
export type RpcError = { code: number; message: string; data?: unknown };
export type IncomingHandler = (params: Json) => unknown;

// Minimal newline-delimited JSON-RPC client; deliberately independent of core's adapter and of the ACP SDK.
export class RawClient {
  readonly stderrLines: string[] = [];
  readonly notifications: { method: string; params: Json }[] = [];
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly handlers = new Map<string, IncomingHandler>();
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: RpcError) => void }>();

  readonly child: ChildProcess;

  private constructor(child: ChildProcess) {
    this.child = child;
    lines(child.stdout!, (line) => this.onMessage(JSON.parse(line) as Json));
    lines(child.stderr!, (line) => this.stderrLines.push(line));
    // 'close' (not 'exit') fires after stdout/stderr are drained, so buffers are complete once this resolves.
    this.exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  }

  // `scenario` is a name under packages/mock-agent/scenarios, an absolute path, or an inline scenario object.
  static spawn(
    scenario: string | object,
    opts: { env?: Record<string, string>; tmpDir?: string } = {},
  ): RawClient {
    let file: string;
    if (typeof scenario === 'object') {
      file = path.join(opts.tmpDir ?? mkdtempSync(path.join(os.tmpdir(), 'mock-scn-')), 'scenario.json');
      writeFileSync(file, JSON.stringify(scenario));
    } else {
      file = path.isAbsolute(scenario) ? scenario : scenarioPath(scenario);
    }
    const env = { ...process.env, ...opts.env };
    delete env.ORCHESTRA_MOCK_SCENARIO;
    env.ORCHESTRA_MOCK_SCENARIO = file;
    return new RawClient(
      spawn(process.execPath, [MOCK_AGENT_MAIN], { env, stdio: ['pipe', 'pipe', 'pipe'] }),
    );
  }

  static spawnWithoutScenario(): RawClient {
    const env = { ...process.env };
    delete env.ORCHESTRA_MOCK_SCENARIO;
    return new RawClient(
      spawn(process.execPath, [MOCK_AGENT_MAIN], { env, stdio: ['pipe', 'pipe', 'pipe'] }),
    );
  }

  on(method: string, handler: IncomingHandler): this {
    this.handlers.set(method, handler);
    return this;
  }

  request(method: string, params: Json = {}): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json = {}): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  // initialize + session/new; returns the session id.
  async open(cwd: string): Promise<string> {
    await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const res = await this.request('session/new', { cwd, mcpServers: [] });
    return res.sessionId as string;
  }

  prompt(sessionId: string, text = 'go'): Promise<Json> {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  }

  // Updates received so far, as `sessionUpdate` discriminators with their payloads.
  updates(): Json[] {
    return this.notifications
      .filter((n) => n.method === 'session/update')
      .map((n) => n.params.update as Json);
  }

  // Resolves once a session/update matching `pred` has arrived.
  async waitForUpdate(pred: (u: Json) => boolean, timeoutMs = 10_000): Promise<Json> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.updates().find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error('timed out waiting for update');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  stderrJson(): Json[] {
    return this.stderrLines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Json);
  }

  kill(): void {
    this.child.kill();
  }

  private send(msg: Json): void {
    this.child.stdin!.write(JSON.stringify(msg) + '\n');
  }

  private onMessage(msg: Json): void {
    const { id, method } = msg as { id?: number; method?: string };
    if (method !== undefined) {
      const params = (msg.params ?? {}) as Json;
      if (id === undefined) {
        this.notifications.push({ method, params });
        return;
      }
      const handler = this.handlers.get(method);
      if (!handler) {
        this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no handler for ${method}` } });
        return;
      }
      Promise.resolve()
        .then(() => handler(params))
        .then(
          (result) => this.send({ jsonrpc: '2.0', id, result: result ?? null }),
          (e: unknown) => this.send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e) } }),
        );
      return;
    }
    const waiter = this.pending.get(id as number);
    if (!waiter) return;
    this.pending.delete(id as number);
    if (msg.error) waiter.reject(msg.error as RpcError);
    else waiter.resolve(msg.result);
  }
}

function lines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
}

export function makeTmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mock-agent-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
