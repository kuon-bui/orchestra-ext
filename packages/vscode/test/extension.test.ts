import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreEvent } from '@orchestra/protocol';
import type { CoreManager } from '../src/core-manager.ts';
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
});
