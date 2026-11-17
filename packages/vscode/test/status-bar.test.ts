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

    const item = controller.getItem() as unknown as { text: string; command: string; tooltip: string };

    controller.setState('starting');
    expect(item.text).toContain('Starting');

    controller.setState('connected');
    expect(item.text).toBe('$(organization) Orchestra');
    expect(item.command).toBe('orchestra.openBoard');

    controller.setState('error', 'Executable not found');
    expect(item.text).toContain('$(error)');
    expect(item.command).toBe('workbench.action.openSettings');
    expect(item.tooltip).toContain('Executable not found');

    controller.dispose();
  });
});
