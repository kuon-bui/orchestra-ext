import type { HostBridge, IdeMethodName, IdeParams, IdeResult } from './types.ts';

declare global {
  interface Window {
    acquireVsCodeApi?: () => {
      postMessage: (message: unknown) => void;
      setState: (state: unknown) => void;
      getState: () => unknown;
    };
    cefQuery?: (options: {
      request: string;
      onSuccess: (response: string) => void;
      onFailure: (errorCode: number, errorMessage: string) => void;
    }) => void;
  }
}

export type MockHostBridge = HostBridge & {
  simulateHostMessage(message: unknown): void;
  onHostReceive(listener: (message: unknown) => void): () => void;
  setIdeHandler<M extends IdeMethodName>(
    method: M,
    handler: (params: IdeParams<M>) => Promise<IdeResult<M>> | IdeResult<M>,
  ): void;
};

export function createMockBridge(): MockHostBridge {
  const uiListeners = new Set<(message: unknown) => void>();
  const hostListeners = new Set<(message: unknown) => void>();
  const ideHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();

  return {
    send(message: unknown) {
      for (const l of hostListeners) {
        try {
          l(message);
        } catch {
          // ignore
        }
      }
    },
    onMessage(listener: (message: unknown) => void) {
      uiListeners.add(listener);
      return () => uiListeners.delete(listener);
    },
    onHostReceive(listener: (message: unknown) => void) {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    simulateHostMessage(message: unknown) {
      for (const l of uiListeners) {
        try {
          l(message);
        } catch {
          // ignore
        }
      }
    },
    setIdeHandler<M extends IdeMethodName>(
      method: M,
      handler: (params: IdeParams<M>) => Promise<IdeResult<M>> | IdeResult<M>,
    ) {
      ideHandlers.set(method, handler as (params: unknown) => Promise<unknown> | unknown);
    },
    async callIde<M extends IdeMethodName>(method: M, params: IdeParams<M>): Promise<IdeResult<M>> {
      const handler = ideHandlers.get(method);
      if (handler) {
        return (await handler(params)) as IdeResult<M>;
      }
      return null as unknown as IdeResult<M>;
    },
  };
}

export function createVsCodeBridge(): HostBridge {
  const vscode = typeof window !== 'undefined' && window.acquireVsCodeApi ? window.acquireVsCodeApi() : undefined;
  const listeners = new Set<(message: unknown) => void>();

  if (typeof window !== 'undefined') {
    window.addEventListener('message', (event: MessageEvent) => {
      for (const l of listeners) {
        try {
          l(event.data);
        } catch {
          // ignore
        }
      }
    });
  }

  let nextReqId = 1;
  const pendingIde = new Map<string, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();

  if (typeof window !== 'undefined') {
    window.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { jsonrpc?: string; id?: string; result?: unknown; error?: unknown };
      if (data && data.jsonrpc === '2.0' && typeof data.id === 'string' && pendingIde.has(data.id)) {
        const p = pendingIde.get(data.id)!;
        pendingIde.delete(data.id);
        if (data.error) p.reject(data.error);
        else p.resolve(data.result);
      }
    });
  }

  return {
    send(message: unknown) {
      if (vscode) {
        vscode.postMessage(message);
      }
    },
    onMessage(listener: (message: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callIde<M extends IdeMethodName>(method: M, params: IdeParams<M>): Promise<IdeResult<M>> {
      return new Promise<IdeResult<M>>((resolve, reject) => {
        const id = `ide_${nextReqId++}`;
        pendingIde.set(id, { resolve: resolve as (val: unknown) => void, reject });
        if (vscode) {
          vscode.postMessage({ jsonrpc: '2.0', id, method, params });
        } else {
          pendingIde.delete(id);
          reject(new Error('VS Code API not available'));
        }
      });
    },
  };
}

export function createIntelliJBridge(): HostBridge {
  const listeners = new Set<(message: unknown) => void>();
  let nextReqId = 1;

  if (typeof window !== 'undefined') {
    (window as unknown as { orchestraReceive?: (data: unknown) => void }).orchestraReceive = (
      data: unknown,
    ) => {
      for (const l of listeners) {
        try {
          l(data);
        } catch {
          // ignore
        }
      }
    };
  }

  return {
    send(message: unknown) {
      if (typeof window !== 'undefined' && window.cefQuery) {
        window.cefQuery({
          request: typeof message === 'string' ? message : JSON.stringify(message),
          onSuccess: (response: string) => {
            try {
              const parsed = JSON.parse(response);
              for (const l of listeners) l(parsed);
            } catch {
              // ignore
            }
          },
          onFailure: () => {
            // ignore
          },
        });
      }
    },
    onMessage(listener: (message: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callIde<M extends IdeMethodName>(method: M, params: IdeParams<M>): Promise<IdeResult<M>> {
      return new Promise<IdeResult<M>>((resolve, reject) => {
        const id = nextReqId++;
        if (typeof window !== 'undefined' && window.cefQuery) {
          window.cefQuery({
            request: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            onSuccess: (response: string) => {
              try {
                const parsed = JSON.parse(response);
                resolve(parsed.result);
              } catch (err) {
                reject(err);
              }
            },
            onFailure: (_code: number, msg: string) => {
              reject(new Error(msg));
            },
          });
        } else {
          reject(new Error('IntelliJ cefQuery not available'));
        }
      });
    },
  };
}
