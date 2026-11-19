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

type CefQuery = (options: {
  request: string;
  onSuccess: (response: string) => void;
  onFailure: (errorCode: number, errorMessage: string) => void;
}) => void;

/** The page globals the IntelliJ host uses (`JBCefJSQuery` installs `cefQuery`; the host calls `orchestraReceive`). */
export type IntelliJWindow = {
  cefQuery?: CefQuery;
  orchestraReceive?: (frame: unknown) => void;
};

type Frame = { jsonrpc?: string; id?: number | string; method?: string; result?: unknown; error?: unknown };

/**
 * Bridge for the IntelliJ tool window (JCEF). Every frame, core JSON-RPC and `ide.*` alike, goes to the host through
 * `window.cefQuery`; the host answers through `window.orchestraReceive(frame)` (core responses and notifications, and
 * `ide.*` responses whose id is `ide_N`). The host installs `cefQuery` after the page loaded, so frames sent before
 * that are queued and flushed, in order, once it exists (at the latest on the host's first `orchestraReceive`). A frame
 * the host fails to take (`onFailure`) rejects its `ide.*` call or comes back to the client as an error response.
 */
export function createIntelliJBridge(
  win: IntelliJWindow = typeof window !== 'undefined' ? (window as IntelliJWindow) : {},
): HostBridge {
  const listeners = new Set<(message: unknown) => void>();
  const pendingIde = new Map<string, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
  const queue: Frame[] = [];
  let nextReqId = 1;

  const deliver = (message: unknown) => {
    for (const l of listeners) {
      try {
        l(message);
      } catch {
        // ignore
      }
    }
  };

  const post = (frame: Frame, cefQuery: CefQuery) => {
    cefQuery({
      request: JSON.stringify(frame),
      // Answers come through orchestraReceive; the query itself only says the host took the frame.
      onSuccess: () => {},
      onFailure: (errorCode: number, errorMessage: string) => {
        const message = errorMessage || `IntelliJ host error ${errorCode}`;
        if (typeof frame.id === 'string' && pendingIde.has(frame.id)) {
          const p = pendingIde.get(frame.id)!;
          pendingIde.delete(frame.id);
          p.reject(new Error(message));
        } else if (frame.id !== undefined) {
          deliver({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message } });
        }
      },
    });
  };

  const flush = () => {
    const cefQuery = win.cefQuery;
    if (!cefQuery) return false;
    while (queue.length > 0) post(queue.shift()!, cefQuery);
    return true;
  };

  const enqueue = (frame: Frame) => {
    queue.push(frame);
    flush();
  };

  win.orchestraReceive = (raw: unknown) => {
    flush();
    let frame: unknown = raw;
    if (typeof raw === 'string') {
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
    }
    const msg = frame as Frame | null;
    if (msg && typeof msg.id === 'string' && pendingIde.has(msg.id) && ('result' in msg || 'error' in msg)) {
      const p = pendingIde.get(msg.id)!;
      pendingIde.delete(msg.id);
      if (msg.error) {
        const err = msg.error as { message?: unknown };
        p.reject(Object.assign(new Error(typeof err.message === 'string' ? err.message : 'IDE error'), msg.error));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    deliver(frame);
  };

  return {
    send(message: unknown) {
      enqueue((typeof message === 'string' ? JSON.parse(message) : message) as Frame);
    },
    onMessage(listener: (message: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callIde<M extends IdeMethodName>(method: M, params: IdeParams<M>): Promise<IdeResult<M>> {
      return new Promise<IdeResult<M>>((resolve, reject) => {
        const id = `ide_${nextReqId++}`;
        pendingIde.set(id, { resolve: resolve as (val: unknown) => void, reject });
        enqueue({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) } as Frame);
      });
    },
  };
}

/**
 * Which host the page runs in: VS Code (`acquireVsCodeApi`), IntelliJ (`cefQuery`, or `?host=intellij` in the page URL,
 * because the IntelliJ host installs `cefQuery` only after the page loaded), otherwise the mock bridge (dev server).
 */
export function detectHost(win: { acquireVsCodeApi?: unknown; cefQuery?: unknown }, search: string): 'vscode' | 'intellij' | 'mock' {
  if (win.acquireVsCodeApi) return 'vscode';
  if (win.cefQuery || new URLSearchParams(search).get('host') === 'intellij') return 'intellij';
  return 'mock';
}
