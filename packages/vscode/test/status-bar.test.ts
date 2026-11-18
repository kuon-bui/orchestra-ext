import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreEvent } from '@orchestra/protocol';
import type { CoreManager } from '../src/core-manager.ts';
import { StatusBarController } from '../src/status-bar.ts';
import { createMockVscode } from './helpers/mock-vscode.ts';

describe('StatusBarController', () => {
  it('updates status bar item text and visibility on run.started and run.ended', () => {
    const vsc = createMockVscode();
    let listener: ((e: CoreEvent) => void) | undefined;
    const mockCoreManager = {
      onEvent: (cb: (e: CoreEvent) => void) => {
        listener = cb;
        return () => {};
      },
    };

    const controller = new StatusBarController({
      coreManager: mockCoreManager as unknown as CoreManager,
      vscode: vsc as unknown as typeof vscode,
    });

    const item = controller.getItem() as unknown as { isVisible: () => boolean; text: string };
    expect(item.isVisible()).toBe(true);
    expect(item.text).toContain('Orchestra');

    // 1 agent starts
    listener!({
      seq: 1,
      taskId: 't1',
      runId: 'r1',
      type: 'run.started',
      ts: Date.now(),
      payload: {},
    });

    expect(item.text).toContain('1 agent');

    // Second agent starts
    listener!({
      seq: 2,
      taskId: 't1',
      runId: 'r2',
      type: 'run.started',
      ts: Date.now(),
      payload: {},
    });

    expect(item.text).toContain('2 agents');

    // 1 agent finishes
    listener!({
      seq: 3,
      taskId: 't1',
      runId: 'r1',
      type: 'run.ended',
      ts: Date.now(),
      payload: {},
    });

    expect(item.text).toContain('1 agent');

    // Second agent finishes
    listener!({
      seq: 4,
      taskId: 't1',
      runId: 'r2',
      type: 'run.ended',
      ts: Date.now(),
      payload: {},
    });

    expect(item.text).not.toContain('agents running');
    expect(item.text).toContain('Orchestra');

    controller.dispose();
  });

  it('supports starting, connected, and error states with open settings command on error', () => {
    const vsc = createMockVscode();
    const mockCoreManager = {
      onEvent: () => () => {},
    };

    const controller = new StatusBarController({
      coreManager: mockCoreManager as unknown as CoreManager,
      vscode: vsc as unknown as typeof vscode,
    });

    const item = controller.getItem() as unknown as { text: string; command: unknown; tooltip: string };

    controller.setState('starting');
    expect(item.text).toContain('Starting');

    controller.setState('connected');
    expect(item.text).toBe('$(organization) Orchestra');
    expect(item.command).toBe('orchestra.openBoard');

    controller.setState('error', 'Executable not found');
    expect(item.text).toContain('$(error)');
    expect(item.command).toMatchObject({ command: 'workbench.action.openSettings' });
    expect(item.tooltip).toContain('Executable not found');

    controller.dispose();
  });
});

describe('StatusBarController (P2.18)', () => {
  const make = () => {
    const vsc = createMockVscode();
    const controller = new StatusBarController({
      coreManager: { onEvent: () => () => {} } as unknown as CoreManager,
      vscode: vsc as unknown as typeof vscode,
    });
    return { controller, item: controller.getItem() as unknown as { text: string; command: unknown; tooltip: string } };
  };

  it('on error, opens the settings filtered to orchestra.corePath and shows the error in the tooltip', () => {
    const { controller, item } = make();
    controller.setState('error', 'EACCES: permission denied, spawn C:/core.exe');
    expect(item.command).toEqual({
      command: 'workbench.action.openSettings',
      title: 'Open Orchestra settings',
      arguments: ['orchestra.corePath'],
    });
    expect(item.tooltip).toContain('EACCES: permission denied, spawn C:/core.exe');
    controller.dispose();
  });

  it('has a reconnecting state', () => {
    const { controller, item } = make();
    controller.setState('reconnecting', 'attempt 2');
    expect(item.text).toBe('$(sync~spin) Orchestra: Reconnecting...');
    expect(item.tooltip).toContain('attempt 2');
    controller.dispose();
  });

  it('a core that keeps crashing shows it, with the last error, and a click opens the board to retry (P2.19 R2)', () => {
    const { controller, item } = make();
    controller.setState('crashing', 'Last error: The Orchestra core closed the connection 0 s after connecting');
    expect(item.text).toBe('$(error) Orchestra: core keeps crashing');
    expect(item.tooltip).toContain('closed the connection 0 s after connecting');
    expect(item.command).toBe('orchestra.openBoard');
    controller.dispose();
  });
});
