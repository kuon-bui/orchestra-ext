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
