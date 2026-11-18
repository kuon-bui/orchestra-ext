import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreEvent } from '@orchestra/protocol';
import { BoardViewProvider } from '../src/board-provider.ts';
import type { CoreManager } from '../src/core-manager.ts';
import { createMockVscode, MockUri } from './helpers/mock-vscode.ts';

describe('BoardViewProvider', () => {
  it('generates secure HTML with CSP nonces and webview URIs', () => {
    const vscode = createMockVscode();
    const mockCoreManager = {
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      isConnected: () => true,
      ensureConnected: async () => 'connected',
      onConnectionChange: () => () => {},
    };

    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: mockCoreManager as unknown as CoreManager,
      vscode: vscode as unknown as typeof import('vscode'),
    });

    const webview = {
      asWebviewUri: (uri: MockUri) => MockUri.parse(`vscode-webview://authority${uri.path}`),
      cspSource: 'vscode-webview:',
    };

    const html = provider.getHtmlForWebview(webview as unknown as vscode.Webview);
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('default-src \'none\'');
    expect(html).toContain('script-src \'nonce-');
    expect(html).toContain('style-src vscode-webview: \'unsafe-inline\'');
  });

  it('handles ide.openFile and ide.notify messages from webview', async () => {
    const vscode = createMockVscode();
    const mockCoreManager = {
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      isConnected: () => true,
      ensureConnected: async () => 'connected',
      onConnectionChange: () => () => {},
    };

    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: mockCoreManager as unknown as CoreManager,
      vscode: vscode as unknown as typeof import('vscode'),
    });

    const postedBack: Array<{ id?: string | number; result?: Record<string, unknown> }> = [];
    let messageListener: (msg: unknown) => void = () => {};

    const mockWebviewView = {
      webview: {
        asWebviewUri: (u: MockUri) => u,
        cspSource: 'vscode-webview:',
        onDidReceiveMessage: (fn: (msg: unknown) => void) => {
          messageListener = fn;
        },
        postMessage: (msg: { id?: string | number; result?: Record<string, unknown> }) => {
          postedBack.push(msg);
        },
      },
      show: () => {},
    };

    provider.resolveWebviewView(mockWebviewView as unknown as vscode.WebviewView);

    // 1. Send ide.notify
    await messageListener({
      jsonrpc: '2.0',
      id: 1,
      method: 'ide.notify',
      params: { level: 'info', message: 'Hello from webview' },
    });

    expect(vscode.window.getMessages()).toHaveLength(1);
    expect(vscode.window.getMessages()[0]?.message).toBe('Hello from webview');
    expect(postedBack.some((m) => m.id === 1 && m.result !== undefined)).toBe(true);

    // 2. Send ide.getContext
    await messageListener({
      jsonrpc: '2.0',
      id: 2,
      method: 'ide.getContext',
      params: {},
    });

    const contextReply = postedBack.find((m) => m.id === 2);
    expect(contextReply).toBeDefined();
    expect(contextReply?.result?.['workspaceRoot']).toBeDefined();

    // 3. Send ide.openDiff
    await messageListener({
      jsonrpc: '2.0',
      id: 3,
      method: 'ide.openDiff',
      params: { path: 'src/main.ts', leftRef: 'main', rightRef: 'head', title: 'Diff' },
    });

    const executed = vscode.commands.getExecuted();
    expect(executed.some((e) => e.command === 'vscode.diff')).toBe(true);
  });

  it('forwards core RPC calls and streams events', async () => {
    const vscode = createMockVscode();
    const coreCalls: { method: string; params: unknown }[] = [];
    let eventCallback: ((e: CoreEvent) => void) | undefined;

    const mockCoreManager = {
      call: async (method: string, params: unknown) => {
        coreCalls.push({ method, params });
        if (method === 'task.list') {
          return { items: [{ id: 't1', title: 'Task 1' }] };
        }
        return {};
      },
      onEvent: (cb: (e: CoreEvent) => void) => {
        eventCallback = cb;
        return () => {};
      },
      onRevealRequested: () => () => {},
      isConnected: () => true,
      ensureConnected: async () => 'connected',
      onConnectionChange: () => () => {},
    };

    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: mockCoreManager as unknown as CoreManager,
      vscode: vscode as unknown as typeof import('vscode'),
    });

    const postedBack: Array<{ id?: string | number; method?: string; params?: CoreEvent; result?: { items?: unknown[] } }> = [];
    let messageListener: (msg: unknown) => void = () => {};

    const mockWebviewView = {
      webview: {
        asWebviewUri: (u: MockUri) => u,
        cspSource: 'vscode-webview:',
        onDidReceiveMessage: (fn: (msg: unknown) => void) => {
          messageListener = fn;
        },
        postMessage: (msg: { id?: string | number; method?: string; params?: CoreEvent; result?: { items?: unknown[] } }) => {
          postedBack.push(msg);
        },
      },
      show: () => {},
    };

    provider.resolveWebviewView(mockWebviewView as unknown as vscode.WebviewView);

    // Call task.list
    await messageListener({
      jsonrpc: '2.0',
      id: 'core_1',
      method: 'task.list',
      params: { limit: 10 },
    });

    expect(coreCalls).toHaveLength(1);
    expect(coreCalls[0]?.method).toBe('task.list');
    expect(postedBack.some((m) => m.id === 'core_1' && m.result?.items?.length === 1)).toBe(true);

    // Push event
    const sampleEvent: CoreEvent = {
      seq: 1,
      taskId: 't1',
      type: 'task.created',
      ts: Date.now(),
      payload: {},
    };
    eventCallback!(sampleEvent);

    expect(postedBack.some((m) => m.method === 'event' && m.params?.seq === 1)).toBe(true);
  });
  describe('reveal', () => {
    function makeProvider() {
      const vscode = createMockVscode();
      let revealCb: ((p: { taskId: string; view?: string }) => void) | undefined;
      const mockCoreManager = {
        call: async () => ({}),
        onEvent: () => () => {},
        onRevealRequested: (cb: (p: { taskId: string; view?: string }) => void) => {
          revealCb = cb;
          return () => {};
        },
        isConnected: () => true,
        ensureConnected: async () => 'connected',
        onConnectionChange: () => () => {},
      };
      const provider = new BoardViewProvider({
        extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
        coreManager: mockCoreManager as unknown as CoreManager,
        vscode: vscode as unknown as typeof import('vscode'),
      });
      const posted: Array<{ method?: string; params?: CoreEvent }> = [];
      const shows: Array<boolean | undefined> = [];
      let messageListener: (msg: unknown) => void = () => {};
      const view = {
        visible: true,
        webview: {
          asWebviewUri: (u: MockUri) => u,
          cspSource: 'vscode-webview:',
          onDidReceiveMessage: (fn: (msg: unknown) => void) => {
            messageListener = fn;
          },
          postMessage: (msg: { method?: string; params?: CoreEvent }) => {
            posted.push(msg);
          },
        },
        show: (preserveFocus?: boolean) => {
          shows.push(preserveFocus);
        },
      };
      return { vscode, provider, view, posted, shows, revealCb: () => revealCb!, send: (m: unknown) => messageListener(m) };
    }

    it('isVisible reflects the resolved view and is false before one exists', () => {
      const { provider, view } = makeProvider();
      expect(provider.isVisible()).toBe(false);
      provider.resolveWebviewView(view as unknown as vscode.WebviewView);
      expect(provider.isVisible()).toBe(true);
      view.visible = false;
      expect(provider.isVisible()).toBe(false);
    });

    it('reveal shows the view with focus and posts ui.reveal_requested', async () => {
      const { provider, view, posted, shows } = makeProvider();
      provider.resolveWebviewView(view as unknown as vscode.WebviewView);

      await provider.reveal({ taskId: 't1', view: 'plan' }, { preserveFocus: false });

      expect(shows).toEqual([false]);
      expect(posted).toHaveLength(1);
      expect(posted[0]?.method).toBe('event');
      expect(posted[0]?.params?.type).toBe('ui.reveal_requested');
      expect(posted[0]?.params?.taskId).toBe('t1');
      expect(posted[0]?.params?.payload).toEqual({ taskId: 't1', view: 'plan' });
    });

    it('the core-driven reveal keeps focus where it is (existing behaviour)', () => {
      const { provider, view, shows, revealCb } = makeProvider();
      provider.resolveWebviewView(view as unknown as vscode.WebviewView);

      revealCb()({ taskId: 't1', view: 'diff' });

      expect(shows).toEqual([true]);
    });

    it('opens the Orchestra container first when the view was never resolved, then reveals once the board loads', async () => {
      const { vscode, provider, view, posted, send } = makeProvider();

      await provider.reveal({ taskId: 't7', view: 'diff' });
      expect(vscode.commands.getExecuted().map((e) => e.command)).toContain('workbench.view.extension.orchestra');
      expect(posted).toHaveLength(0);

      // The view resolves, and the board's first message shows it is alive.
      provider.resolveWebviewView(view as unknown as vscode.WebviewView);
      expect(posted).toHaveLength(0);
      await send({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} });

      const reveal = posted.find((m) => m.params?.type === 'ui.reveal_requested');
      expect(reveal?.params?.payload).toEqual({ taskId: 't7', view: 'diff' });
    });
  });
});

describe('BoardViewProvider: connection (P2.18)', () => {
  function makeView() {
    const posted: Array<Record<string, unknown>> = [];
    let listener: (msg: unknown) => Promise<void> | void = () => {};
    const view = {
      visible: true,
      webview: {
        asWebviewUri: (u: MockUri) => u,
        cspSource: 'vscode-webview:',
        onDidReceiveMessage: (fn: (msg: unknown) => Promise<void> | void) => {
          listener = fn;
        },
        postMessage: (msg: Record<string, unknown>) => {
          posted.push(msg);
        },
      },
      show: () => {},
    };
    return { view, posted, send: (m: unknown) => listener(m) };
  }

  it('an RPC sent before the core is connected waits for the connection, then succeeds', async () => {
    let connected = false;
    let finishConnect: () => void = () => {};
    const calls: string[] = [];
    const coreManager = {
      isConnected: () => connected,
      ensureConnected: () =>
        new Promise<string>((resolve) => {
          finishConnect = () => {
            connected = true;
            resolve('spawned');
          };
        }),
      call: async (method: string) => {
        if (!connected) throw new Error('Not connected to Orchestra core');
        calls.push(method);
        return { items: [] };
      },
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      onConnectionChange: () => () => {},
    };
    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: coreManager as unknown as CoreManager,
      vscode: createMockVscode() as unknown as typeof import('vscode'),
    });
    const { view, posted, send } = makeView();
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);

    const pending = send({ jsonrpc: '2.0', id: 'core_1', method: 'task.list', params: {} });
    await new Promise((r) => setTimeout(r, 10));
    expect(posted.filter((m) => m['id'] === 'core_1')).toEqual([]);

    finishConnect();
    await pending;
    expect(calls).toEqual(['task.list']);
    expect(posted.find((m) => m['id'] === 'core_1')).toEqual({ jsonrpc: '2.0', id: 'core_1', result: { items: [] } });
  });

  it('answers with the connection error when the core cannot be started', async () => {
    const coreManager = {
      isConnected: () => false,
      ensureConnected: async () => ({ error: 'Orchestra core executable not found' }),
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      onConnectionChange: () => () => {},
    };
    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: coreManager as unknown as CoreManager,
      vscode: createMockVscode() as unknown as typeof import('vscode'),
    });
    const { view, posted, send } = makeView();
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await send({ jsonrpc: '2.0', id: 'core_2', method: 'task.list', params: {} });
    const reply = posted.find((m) => m['id'] === 'core_2') as { error?: { message?: string } } | undefined;
    expect(reply?.error?.message).toBe('Orchestra core executable not found');
  });

  it('tells the board about connection changes, starting with the current one', () => {
    let notify: (s: { state: string }) => void = () => {};
    const coreManager = {
      isConnected: () => false,
      ensureConnected: async () => 'connected',
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      onConnectionChange: (cb: (s: { state: string }) => void) => {
        notify = cb;
        return () => {};
      },
    };
    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: coreManager as unknown as CoreManager,
      vscode: createMockVscode() as unknown as typeof import('vscode'),
    });
    const { view, posted } = makeView();
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    notify({ state: 'disconnected' });
    notify({ state: 'reconnecting' });
    notify({ state: 'connected' });
    (notify as (s: { state: string; error?: string }) => void)({ state: 'crashing', error: 'core closed' });
    expect(posted.filter((m) => m['method'] === 'connection').map((m) => m['params'])).toEqual([
      { connected: false },
      { connected: false },
      { connected: false },
      { connected: true },
      { connected: false, crashed: true, error: 'core closed' },
    ]);
  });

  it('ide.retryCore from the board calls CoreManager.retry and answers whether it retried (P2.19 fix round 1)', async () => {
    let retries = 0;
    let crashed = true;
    const coreManager = {
      isConnected: () => false,
      ensureConnected: async () => ({ error: 'keeps crashing' }),
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      onConnectionChange: () => () => {},
      retry: () => {
        if (!crashed) return undefined;
        crashed = false;
        retries++;
        return Promise.resolve('spawned');
      },
    };
    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: coreManager as unknown as CoreManager,
      vscode: createMockVscode() as unknown as typeof import('vscode'),
    });
    const { view, posted, send } = makeView();
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await send({ jsonrpc: '2.0', id: 'ide_1', method: 'ide.retryCore', params: {} });
    await send({ jsonrpc: '2.0', id: 'ide_2', method: 'ide.retryCore', params: {} });
    expect(retries).toBe(1);
    expect(posted.filter((m) => m['id'] === 'ide_1' || m['id'] === 'ide_2')).toEqual([
      { jsonrpc: '2.0', id: 'ide_1', result: { retried: true } },
      { jsonrpc: '2.0', id: 'ide_2', result: { retried: false } },
    ]);
  });

  it('a failing core-driven reveal never becomes an unhandled rejection', async () => {
    const vsc = createMockVscode();
    vsc.commands.executeCommand = async () => {
      throw new Error('no view container');
    };
    let revealCb: (p: { taskId: string }) => void = () => {};
    const coreManager = {
      isConnected: () => true,
      ensureConnected: async () => 'connected',
      call: async () => ({}),
      onEvent: () => () => {},
      onRevealRequested: (cb: (p: { taskId: string }) => void) => {
        revealCb = cb;
        return () => {};
      },
      onConnectionChange: () => () => {},
    };
    const provider = new BoardViewProvider({
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
      coreManager: coreManager as unknown as CoreManager,
      vscode: vsc as unknown as typeof import('vscode'),
    });
    const { view } = makeView();
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    // A disposed view: reveal() has no view and takes the executeCommand path.
    (provider as unknown as { view?: unknown }).view = undefined;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      revealCb({ taskId: 't1' });
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});
