import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreEvent } from '@orchestra/protocol';
import type { ConnectionState, CoreManager } from '../src/core-manager.ts';
import { activate, deactivate } from '../src/extension.ts';
import { createMockVscode, MockUri } from './helpers/mock-vscode.ts';

describe('Extension Activation', () => {
  it('activates extension and registers all commands, views, and providers', async () => {
    const vsc = createMockVscode();
    const subscriptions: { dispose: () => void }[] = [];
    const context = {
      subscriptions,
      extensionPath: '/ext',
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
    };

    const mockCoreManager = {
      isConnected: () => true,
      tryAutoConnect: async () => false,
      ensureConnected: async () => 'connected',
      call: async (method: string) => {
        if (method === 'agents.list') return [];
        return {};
      },
      onEvent: () => () => {},
      onRevealRequested: () => () => {},
      onConnectionChange: () => () => {},
      retry: () => undefined,
      dispose: () => {},
    };

    await activate(context as unknown as vscode.ExtensionContext, {
      vscode: vsc as unknown as typeof vscode,
      coreManager: mockCoreManager as unknown as CoreManager,
    });

    expect(subscriptions.length).toBeGreaterThanOrEqual(4);

    // Verify commands registered
    const executed = await vsc.commands.executeCommand('orchestra.openBoard');
    expect(executed).toBeDefined();

    deactivate();
  });

  it('wires native notifications to core events and stops them on deactivate', async () => {
    const vsc = createMockVscode();
    const context = {
      subscriptions: [] as { dispose: () => void }[],
      extensionPath: '/ext',
      extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
    };
    const listeners = new Set<(e: CoreEvent) => void>();
    const mockCoreManager = {
      isConnected: () => true,
      ensureConnected: async () => 'connected',
      call: async () => ({}),
      onEvent: (cb: (e: CoreEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      onRevealRequested: () => () => {},
      onConnectionChange: () => () => {},
      retry: () => undefined,
      dispose: () => {},
    };

    await activate(context as unknown as vscode.ExtensionContext, {
      vscode: vsc as unknown as typeof vscode,
      coreManager: mockCoreManager as unknown as CoreManager,
    });

    const event: CoreEvent = {
      seq: 1,
      taskId: 't1',
      type: 'subtask.state_changed',
      ts: Date.now(),
      payload: { subtaskId: 's1', key: 'a', from: 'in_progress', to: 'failed' },
    };
    for (const l of listeners) l(event);
    await new Promise((r) => setImmediate(r));
    expect(vsc.window.getMessages().map((m) => m.message)).toContain('Orchestra: subtask a failed');

    deactivate();
    expect(listeners.size).toBe(0);
  });

  const contextOf = () => ({
    subscriptions: [] as { dispose: () => void }[],
    extensionPath: '/ext',
    extensionUri: MockUri.file('/ext') as unknown as vscode.Uri,
  });
  const quietCore = (extra: Record<string, unknown> = {}) => ({
    isConnected: () => true,
    ensureConnected: async () => 'connected',
    call: async () => [],
    onEvent: () => () => {},
    onRevealRequested: () => () => {},
    onConnectionChange: () => () => {},
    retry: () => undefined,
    dispose: () => {},
    ...extra,
  });

  it('newTaskFromSelection posts host.prefillTask with the selection and file:line (P3.6)', async () => {
    const vsc = createMockVscode() as ReturnType<typeof createMockVscode> & Record<string, unknown>;
    type Provider = { resolveWebviewView: (view: unknown) => void };
    let provider: Provider | undefined;
    (vsc.window as Record<string, unknown>)['registerWebviewViewProvider'] = (_id: string, p: unknown) => {
      provider = p as Provider;
      return { dispose: () => {} };
    };
    (vsc.workspace as Record<string, unknown>)['asRelativePath'] = () => 'src/a.ts';
    (vsc.window as Record<string, unknown>)['activeTextEditor'] = {
      document: {
        uri: MockUri.file('/repo/src/a.ts'),
        languageId: 'typescript',
        getText: (range?: unknown) => (range ? 'const a = 1;\nconst b = 2;' : 'WHOLE FILE'),
      },
      selection: { isEmpty: false, start: { line: 11 }, end: { line: 12 } },
    };
    await activate(contextOf() as unknown as vscode.ExtensionContext, {
      vscode: vsc as unknown as typeof vscode,
      coreManager: quietCore() as unknown as CoreManager,
    });

    // Before the board exists: the container is opened and the prefill waits.
    await vsc.commands.executeCommand('orchestra.newTaskFromSelection');
    expect(vsc.commands.getExecuted().map((e) => e.command)).toContain('workbench.view.extension.orchestra');

    const posted: unknown[] = [];
    let onMessage: ((m: unknown) => Promise<void>) | undefined;
    provider!.resolveWebviewView({
      visible: true,
      show: () => {},
      onDidDispose: () => ({ dispose: () => {} }),
      webview: {
        options: {},
        html: '',
        cspSource: 'vscode-resource:',
        asWebviewUri: (u: unknown) => u,
        postMessage: async (m: unknown) => {
          posted.push(m);
          return true;
        },
        onDidReceiveMessage: (cb: (m: unknown) => Promise<void>) => {
          onMessage = cb;
          return { dispose: () => {} };
        },
      },
    });
    const prefills = () => posted.filter((m) => (m as { method?: string }).method === 'host.prefillTask');
    expect(prefills()).toEqual([]);

    // The board's first message shows its script runs: the prefill goes out.
    await onMessage!({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} });
    const description = 'src/a.ts:12-13\n\n```typescript\nconst a = 1;\nconst b = 2;\n```';
    expect(prefills()).toEqual([{ jsonrpc: '2.0', method: 'host.prefillTask', params: { description } }]);

    // Once loaded, the next one is posted at once.
    await vsc.commands.executeCommand('orchestra.newTaskFromSelection');
    expect(prefills()).toHaveLength(2);
    deactivate();
  });

  it('newTaskFromSelection without a selection prefills only the file and line', async () => {
    const vsc = createMockVscode();
    (vsc.workspace as Record<string, unknown>)['asRelativePath'] = () => 'src/a.ts';
    let provider: { resolveWebviewView: (view: unknown) => void } | undefined;
    (vsc.window as Record<string, unknown>)['registerWebviewViewProvider'] = (_id: string, p: unknown) => {
      provider = p as typeof provider;
      return { dispose: () => {} };
    };
    (vsc.window as Record<string, unknown>)['activeTextEditor'] = {
      document: { uri: MockUri.file('/repo/src/a.ts'), languageId: 'typescript', getText: () => 'WHOLE FILE' },
      selection: { isEmpty: true, start: { line: 4 }, end: { line: 4 } },
    };
    await activate(contextOf() as unknown as vscode.ExtensionContext, {
      vscode: vsc as unknown as typeof vscode,
      coreManager: quietCore() as unknown as CoreManager,
    });
    const posted: unknown[] = [];
    let onMessage: ((m: unknown) => Promise<void>) | undefined;
    provider!.resolveWebviewView({
      visible: true,
      show: () => {},
      onDidDispose: () => ({ dispose: () => {} }),
      webview: {
        options: {},
        html: '',
        cspSource: 'x',
        asWebviewUri: (u: unknown) => u,
        postMessage: async (m: unknown) => {
          posted.push(m);
          return true;
        },
        onDidReceiveMessage: (cb: (m: unknown) => Promise<void>) => {
          onMessage = cb;
          return { dispose: () => {} };
        },
      },
    });
    await onMessage!({ jsonrpc: '2.0', id: 1, method: 'task.list', params: {} });
    await vsc.commands.executeCommand('orchestra.newTaskFromSelection');
    expect(posted).toContainEqual({ jsonrpc: '2.0', method: 'host.prefillTask', params: { description: 'src/a.ts:5' } });
    deactivate();
  });

  it('activates on a host without the MCP provider API (engines ^1.90, P2.19 R3)', async () => {
    for (const lm of [undefined, {}, { registerMcpServerDefinitionProvider: 'not a function' }]) {
      const vsc = createMockVscode() as ReturnType<typeof createMockVscode> & { lm?: unknown };
      if (lm === undefined) delete vsc.lm;
      else vsc.lm = lm;
      const context = contextOf();
      await expect(
        activate(context as unknown as vscode.ExtensionContext, {
          vscode: vsc as unknown as typeof vscode,
          coreManager: quietCore() as unknown as CoreManager,
        }),
      ).resolves.toBeUndefined();
      // Everything else is still there.
      expect(await vsc.commands.executeCommand('orchestra.openBoard')).toBe(true);
      deactivate();
    }
  });

  it('a core that keeps crashing shows on the status bar; Open Board (or a click on it) retries (P2.19 R2)', async () => {
    const vsc = createMockVscode();
    const items: Array<{ text: string; tooltip: string; command: unknown }> = [];
    const create = vsc.window.createStatusBarItem;
    vsc.window.createStatusBarItem = (...args: unknown[]) => {
      const item = create(...args);
      items.push(item);
      return item;
    };
    let notify: (s: ConnectionState) => void = () => {};
    let retries = 0;
    const core = quietCore({
      onConnectionChange: (cb: (s: ConnectionState) => void) => {
        notify = cb;
        return () => {};
      },
      retry: () => {
        retries++;
        return Promise.resolve('spawned');
      },
    });
    await activate(contextOf() as unknown as vscode.ExtensionContext, {
      vscode: vsc as unknown as typeof vscode,
      coreManager: core as unknown as CoreManager,
    });
    notify({ state: 'crashing', error: 'Last error: The Orchestra core closed the connection 0 s after connecting' });
    const item = items[0]!;
    expect(item.text).toBe('$(error) Orchestra: core keeps crashing');
    expect(item.tooltip).toContain('closed the connection');
    expect(item.command).toBe('orchestra.openBoard');

    await vsc.commands.executeCommand(item.command as string);
    expect(retries).toBe(1);
    deactivate();
  });
});
