import type { CoreEvent, ErrorCode, RpcMethodName, RpcParams, RpcResult } from '@orchestra/protocol';
// Not the package barrel: it compiles Ajv validators, which the webview CSP (no 'unsafe-eval') rejects.
import { ErrorCodes, OrchestraError } from '@orchestra/protocol/errors';
import type { HostBridge } from './types.ts';

/** With `connected: false`: whether the host stopped restarting a core that keeps crashing, and its last error. */
export type ConnectionInfo = { crashed: boolean; error?: string };

export class WebUiRpcClient {
  private readonly bridge: HostBridge;
  private nextId = 1;
  private readonly pending = new Map<
    number | string,
    { resolve: (val: unknown) => void; reject: (err: unknown) => void }
  >();
  private readonly eventListeners = new Set<(event: CoreEvent) => void>();
  private readonly connectionListeners = new Set<(connected: boolean, info: ConnectionInfo) => void>();

  constructor(bridge: HostBridge) {
    this.bridge = bridge;

    this.bridge.onMessage((data: unknown) => {
      if (typeof data !== 'object' || data === null) return;
      const msg = data as {
        jsonrpc?: string;
        id?: number | string;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { code?: number; message?: string; data?: unknown };
      };

      if (msg.method === 'event' && msg.params) {
        for (const listener of this.eventListeners) {
          try {
            listener(msg.params as CoreEvent);
          } catch {
            // ignore
          }
        }
        return;
      }

      // The host tells whether the core is reachable (VS Code: CoreManager connection changes).
      if (msg.method === 'connection' && msg.params && typeof msg.params === 'object') {
        const params = msg.params as { connected?: unknown; crashed?: unknown; error?: unknown };
        const connected = params.connected === true;
        const info: ConnectionInfo = {
          crashed: !connected && params.crashed === true,
          ...(typeof params.error === 'string' ? { error: params.error } : {}),
        };
        for (const listener of this.connectionListeners) {
          try {
            listener(connected, info);
          } catch {
            // ignore
          }
        }
        return;
      }

      if (
        msg.id !== undefined &&
        this.pending.has(msg.id) &&
        ('result' in msg || 'error' in msg)
      ) {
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
    });
  }

  call<M extends RpcMethodName>(
    method: M,
    params: RpcParams<M> = {} as RpcParams<M>,
  ): Promise<RpcResult<M>> {
    const id = `core_${this.nextId++}`;
    return new Promise<RpcResult<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (val: unknown) => void, reject });
      try {
        this.bridge.send({ jsonrpc: '2.0', id, method, params });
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

  onConnection(listener: (connected: boolean, info: ConnectionInfo) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }
}
