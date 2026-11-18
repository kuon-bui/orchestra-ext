import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { ErrorCodes, OrchestraError, PROTOCOL_VERSION } from '@orchestra/protocol';
import type { CoreEvent, RpcMethodName, RpcParams, RpcResult } from '@orchestra/protocol';
import { CORE_VERSION } from '../index.ts';
import { isSeaBinary } from '../util/sea.ts';
import { readCoreLock } from './lock.ts';

export type ConnectOrSpawnOptions = {
  clientName?: string;
  clientVersion?: string;
  clientKind?: 'cli' | 'ide' | 'probe';
  timeoutMs?: number;
  spawnAllowed?: boolean;
  spawnCommand?: { command: string; args: string[] };
};

export class RpcClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number | string,
    { resolve: (val: unknown) => void; reject: (err: unknown) => void }
  >();
  private readonly eventListeners = new Set<(event: CoreEvent) => void>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.on('message', (data: Buffer | string) => {
      let rawText: string;
      if (typeof data === 'string') rawText = data;
      else if (Buffer.isBuffer(data)) rawText = data.toString('utf8');
      else rawText = Buffer.from(data as ArrayBuffer).toString('utf8');

      try {
        const msg = JSON.parse(rawText);
        if (msg.method === 'event' && msg.params) {
          for (const listener of this.eventListeners) {
            try {
              listener(msg.params as CoreEvent);
            } catch {
              // Ignore listener error
            }
          }
          return;
        }

        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(
              new OrchestraError(
                msg.error.code ?? -32603,
                msg.error.message ?? 'RPC error',
                msg.error.data,
              ),
            );
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // Ignore JSON parse errors on incoming frame
      }
    });

    this.ws.on('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new OrchestraError(ErrorCodes.InvalidState, 'RPC connection closed'));
      }
      this.pending.clear();
    });
  }

  call<M extends RpcMethodName>(method: M, params: RpcParams<M> = {} as RpcParams<M>): Promise<RpcResult<M>> {
    const id = this.nextId++;
    return new Promise<RpcResult<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (val: unknown) => void, reject });
      try {
        this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  onEvent(listener: (event: CoreEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    const handler = (code: number, reason: Buffer) => listener(code, reason.toString('utf8'));
    this.ws.on('close', handler);
    return () => this.ws.off('close', handler);
  }

  async subscribeEvents(taskId?: string, sinceSeq?: number): Promise<string> {
    const res = await this.call('events.subscribe', { taskId, sinceSeq });
    return res.subscriptionId;
  }

  close(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        resolve();
        return;
      }
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

function tryConnect(
  port: number,
  token: string,
  repoPath: string,
  clientName: string,
  clientVersion: string,
  clientKind?: 'cli' | 'ide' | 'probe',
): Promise<RpcClient> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
    } catch (e) {
      reject(e);
      return;
    }

    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('Connection timeout'));
    }, 2000);

    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.once('open', async () => {
      const client = new RpcClient(ws);
      try {
        await client.call('hello', {
          token,
          clientName,
          clientVersion,
          clientKind,
          protocolVersion: PROTOCOL_VERSION,
          workspaceRoot: repoPath,
        });
        clearTimeout(timer);
        resolve(client);
      } catch (err) {
        clearTimeout(timer);
        await client.close().catch(() => {});
        reject(err);
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const DEFAULT_MAIN_PATH = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

/**
 * How to start `serve` for `repoPath` with this same core: `node main.ts serve …` from source, or the
 * single executable itself (`orchestra-core serve …`: it is not Node and takes no script argument).
 */
export function defaultServeCommand(
  repoPath: string,
  options: { isSea?: () => boolean; execPath?: string } = {},
): { command: string; args: string[] } {
  const command = options.execPath ?? process.execPath;
  const serve = ['serve', '--repo', repoPath];
  const sea = (options.isSea ?? isSeaBinary)();
  return { command, args: sea ? serve : [DEFAULT_MAIN_PATH, ...serve] };
}

export async function connectOrSpawn(
  repoPath: string,
  options: ConnectOrSpawnOptions = {},
): Promise<RpcClient> {
  const clientName = options.clientName ?? 'cli';
  const clientVersion = options.clientVersion ?? CORE_VERSION;
  // The CLI and the MCP server connect through here: their actions are recorded as made from the CLI.
  const clientKind = options.clientKind ?? 'cli';
  const timeoutMs = options.timeoutMs ?? 10_000;
  const spawnAllowed = options.spawnAllowed ?? true;

  // 1. Try reading lock and connecting directly
  let lock = readCoreLock(repoPath);
  if (lock && lock.port === 0) {
    const pollStart = Date.now();
    const waitStartingMs = Math.min(timeoutMs, 10_000);
    while (Date.now() - pollStart < waitStartingMs) {
      await sleep(50);
      lock = readCoreLock(repoPath);
      if (!lock || lock.port > 0) break;
    }
  }
  if (lock && lock.port > 0) {
    try {
      return await tryConnect(lock.port, lock.token, repoPath, clientName, clientVersion, clientKind);
    } catch {
      // Lock exists but not reachable; maybe stale or restarting
    }
  }

  if (!spawnAllowed) {
    throw new OrchestraError(
      ErrorCodes.NotFound,
      `No running Orchestra core found for repo at ${repoPath}`,
    );
  }

  // 2. Spawn core server detached
  const { command: cmd, args } = options.spawnCommand ?? defaultServeCommand(repoPath);

  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  // 3. Poll for core.lock and try connecting until timeout
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(100);
    const currentLock = readCoreLock(repoPath);
    if (currentLock) {
      try {
        return await tryConnect(
          currentLock.port,
          currentLock.token,
          repoPath,
          clientName,
          clientVersion,
          clientKind,
        );
      } catch {
        // Continue polling until fully up
      }
    }
  }

  throw new OrchestraError(
    ErrorCodes.NotFound,
    `Timed out after ${timeoutMs}ms waiting for Orchestra core to start at ${repoPath}`,
  );
}
