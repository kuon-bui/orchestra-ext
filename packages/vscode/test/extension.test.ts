import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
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
});
