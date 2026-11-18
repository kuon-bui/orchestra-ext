import type * as vscode from 'vscode';
import type { CoreManager } from './core-manager.ts';

export type StatusBarControllerOptions = {
  coreManager: CoreManager;
  vscode?: typeof vscode;
};

export type StatusBarState = 'starting' | 'connected' | 'reconnecting' | 'error' | 'crashing';

/** Opens the Settings editor filtered to the core path, the setting to look at when the core cannot start. */
const OPEN_CORE_SETTINGS = {
  command: 'workbench.action.openSettings',
  title: 'Open Orchestra settings',
  arguments: ['orchestra.corePath'],
};

export class StatusBarController {
  private readonly item: vscode.StatusBarItem;
  private readonly unsubs: (() => void)[] = [];
  private activeRuns = new Set<string>();
  private state: StatusBarState = 'connected';
  private errorMessage?: string;

  constructor(options: StatusBarControllerOptions) {
    const vsc = options.vscode ?? (globalThis as unknown as { vscode: typeof vscode }).vscode;
    this.item = vsc.window.createStatusBarItem(vsc.StatusBarAlignment.Left, 100);
    this.item.command = 'orchestra.openBoard';
    this.item.tooltip = 'Orchestra: Multi-agent coordination';
    this.update();
    this.item.show();

    const unsub = options.coreManager.onEvent((event) => {
      if (event.type === 'run.started') {
        const runId = event.runId ?? (event.payload as { runId?: string })?.runId;
        if (runId) this.activeRuns.add(runId);
        this.update();
      } else if (event.type === 'run.ended') {
        const runId = event.runId ?? (event.payload as { runId?: string })?.runId;
        if (runId) this.activeRuns.delete(runId);
        this.update();
      }
    });
    this.unsubs.push(unsub);
  }

  getItem(): vscode.StatusBarItem {
    return this.item;
  }

  setState(state: StatusBarState, message?: string): void {
    this.state = state;
    this.errorMessage = message;
    this.update();
  }

  private update(): void {
    if (this.state === 'starting') {
      this.item.text = '$(sync~spin) Orchestra: Starting...';
      this.item.command = 'orchestra.openBoard';
      this.item.tooltip = 'Orchestra: Starting bundled core...';
      return;
    }

    if (this.state === 'reconnecting') {
      this.item.text = '$(sync~spin) Orchestra: Reconnecting...';
      this.item.command = 'orchestra.openBoard';
      this.item.tooltip = `Orchestra: lost the connection to the core, reconnecting${this.errorMessage ? ` (${this.errorMessage})` : ''}`;
      return;
    }

    if (this.state === 'crashing') {
      // Stopped after too many restarts: a click opens the board, which retries.
      this.item.text = '$(error) Orchestra: core keeps crashing';
      this.item.command = 'orchestra.openBoard';
      this.item.tooltip = `${this.errorMessage ?? 'Orchestra: the core keeps crashing.'}\n\nClick to retry.`;
      return;
    }

    if (this.state === 'error') {
      this.item.text = '$(error) Orchestra';
      this.item.command = OPEN_CORE_SETTINGS;
      this.item.tooltip = this.errorMessage ?? 'Orchestra core error. Click to open settings.';
      return;
    }

    this.item.command = 'orchestra.openBoard';
    this.item.tooltip = 'Orchestra: Multi-agent coordination';
    const count = this.activeRuns.size;
    if (count > 0) {
      this.item.text = `$(organization) Orchestra: ${count} ${count === 1 ? 'agent' : 'agents'}`;
    } else {
      this.item.text = '$(organization) Orchestra';
    }
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.item.dispose();
  }
}
