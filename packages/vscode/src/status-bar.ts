import type * as vscode from 'vscode';
import type { CoreManager } from './core-manager.ts';

export type StatusBarControllerOptions = {
  coreManager: CoreManager;
  vscode?: typeof vscode;
};

export type StatusBarState = 'starting' | 'connected' | 'error';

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

    if (this.state === 'error') {
      this.item.text = '$(error) Orchestra';
      this.item.command = 'workbench.action.openSettings';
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
