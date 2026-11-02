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
});
