import { WebSocket } from 'ws';
import type {
  CoreEvent,
  ErrorCode,
  RpcMethodName,
  RpcParams,
  RpcResult,
  UiView,
} from '@orchestra/protocol';
import { ErrorCodes, OrchestraError, PROTOCOL_VERSION } from '@orchestra/protocol';
import { readCoreLock } from './lock.ts';

export type CoreManagerOptions = {
  workspaceRoot: string;
  wsFactory?: (url: string) => WebSocket;
};

export class CoreManager {
  private readonly workspaceRoot: string;
  private readonly wsFactory: (url: string) => WebSocket;
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    string | number,
    { resolve: (val: unknown) => void; reject: (err: unknown) => void }
  >();
  private readonly eventListeners = new Set<(event: CoreEvent) => void>();
  private readonly revealListeners = new Set<(payload: { taskId: string; view?: UiView }) => void>();
  private connected = false;

  constructor(options: CoreManagerOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url));
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(port: number, token: string): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }

    const ws = this.wsFactory(`ws://127.0.0.1:${port}/rpc`);
    this.ws = ws;

    return new Promise<void>((resolve, reject) => {
      let opened = false;

      ws.on('open', async () => {
        opened = true;
        try {
          await this.callInternal('hello', {
            token,
            clientName: 'vscode',
            clientVersion: '0.1.0',
            clientKind: 'ide',
            protocolVersion: PROTOCOL_VERSION,
            workspaceRoot: this.workspaceRoot,
          });
          this.connected = true;
          resolve();
        } catch (err) {
          this.connected = false;
          reject(err);
        }
      });

      ws.on('message', (data: Buffer | string) => {
        let rawText: string;
        if (typeof data === 'string') rawText = data;
        else if (Buffer.isBuffer(data)) rawText = data.toString('utf8');
        else rawText = Buffer.from(data as ArrayBuffer).toString('utf8');

        try {
          const msg = JSON.parse(rawText);
          if (msg.method === 'event' && msg.params) {
            const event = msg.params as CoreEvent;
            for (const l of this.eventListeners) {
              try {
                l(event);
              } catch {
                // ignore
              }
            }
            if (event.type === 'ui.reveal_requested') {
              const payload = event.payload as { taskId: string; view?: UiView };
              for (const l of this.revealListeners) {
                try {
                  l(payload);
                } catch {
                  // ignore
                }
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
                  (msg.error.code ?? ErrorCodes.InvalidState) as ErrorCode,
                  msg.error.message ?? 'RPC error',
                  msg.error.data,
                ),
              );
            } else {
              entry.resolve(msg.result);
            }
          }
        } catch {
          // ignore
        }
      });

      ws.on('close', () => {
        this.connected = false;
        for (const entry of this.pending.values()) {
          entry.reject(new OrchestraError(ErrorCodes.InvalidState, 'Core connection closed'));
        }
        this.pending.clear();
        if (!opened) {
          reject(new Error('Connection closed before opening'));
        }
      });

      ws.on('error', (err) => {
        if (!opened) {
          reject(err);
        }
      });
    });
  }

  call<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M> = {} as RpcParams<M>,
  ): Promise<RpcResult<M>> {
    if (!this.connected || !this.ws) {
      throw new OrchestraError(ErrorCodes.InvalidState, 'Not connected to Orchestra core');
    }
    return this.callInternal(method, params);
  }

  private callInternal<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M> = {} as RpcParams<M>,
  ): Promise<RpcResult<M>> {
    const id = this.nextId++;
    return new Promise<RpcResult<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (val: unknown) => void, reject });
      try {
        this.ws?.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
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

  onRevealRequested(listener: (payload: { taskId: string; view?: UiView }) => void): () => void {
    this.revealListeners.add(listener);
    return () => this.revealListeners.delete(listener);
  }

  async tryAutoConnect(): Promise<boolean> {
    const lock = readCoreLock(this.workspaceRoot);
    if (lock && lock.port > 0 && lock.token) {
      try {
        await this.connect(lock.port, lock.token);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  dispose(): void {
    if (this.ws) {
      this.connected = false;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = undefined;
    }
  }
}
