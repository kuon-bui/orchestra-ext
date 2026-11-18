import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type * as vscode from 'vscode';
import { BoardViewProvider } from './board-provider.ts';
import { connectChatHosts, previewConnectChatHosts } from './chat-hosts.ts';
import { registerCopilotParticipant } from './copilot-participant.ts';
import { CoreManager } from './core-manager.ts';
import { resolveCorePath } from './core-path.ts';
import { OrchestraGitContentProvider } from './diff-provider.ts';
import { registerMcpDefinitionProvider } from './mcp-provider.ts';
import { NotificationController } from './notifications.ts';
import { readMachineSettings } from './settings.ts';
import { StatusBarController } from './status-bar.ts';

export type ActivateOptions = {
  vscode?: typeof vscode;
  coreManager?: CoreManager;
};

let activeCoreManager: CoreManager | undefined;
let activeStatusBar: StatusBarController | undefined;
let activeNotifications: NotificationController | undefined;

function getRuntimeVscode(): typeof vscode {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('vscode');
  } catch {
    return (globalThis as unknown as { vscode: typeof vscode }).vscode;
  }
}

export async function activate(
  context: vscode.ExtensionContext,
  options: ActivateOptions = {},
): Promise<void> {
  const vsc = options.vscode ?? getRuntimeVscode();

  const workspaceRoot =
    vsc.workspace.workspaceFolders && vsc.workspace.workspaceFolders[0]
      ? vsc.workspace.workspaceFolders[0].uri.fsPath
      : process.cwd();

  // Machine-only settings: a workspace's `.vscode/settings.json` must not choose the binary or its env (A1).
  const warnedCorePaths = new Set<string>();
  const coreManager =
    options.coreManager ??
    new CoreManager({
      workspaceRoot,
      clientName: vsc.env?.appName ?? 'Visual Studio Code',
      corePath: () => {
        const resolved = resolveCorePath({
          setting: readMachineSettings(vsc).corePath,
          extensionPath: context.extensionPath,
          platform: process.platform,
          exists: existsSync,
        });
        if (resolved.ok && resolved.warning && !warnedCorePaths.has(resolved.warning)) {
          warnedCorePaths.add(resolved.warning);
          void Promise.resolve(vsc.window.showWarningMessage(`Orchestra: ${resolved.warning}`)).catch(() => {});
        }
        return resolved;
      },
      coreEnv: () => readMachineSettings(vsc).coreEnv,
      spawnCore: (cmd, args, env) => {
        const child = spawn(cmd, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        });
        child.unref();
        // CoreManager reports a spawn `error` (EACCES, ENOENT, …) instead of waiting for the lock.
        return child;
      },
    });
  activeCoreManager = coreManager;

  // 1. Virtual Diff Provider for orchestra-git:
  const diffProvider = new OrchestraGitContentProvider(coreManager);
  context.subscriptions.push(
    vsc.workspace.registerTextDocumentContentProvider(
      OrchestraGitContentProvider.scheme,
      diffProvider as unknown as vscode.TextDocumentContentProvider,
    ),
  );

  // 2. Activity Bar Board Webview Provider
  const boardProvider = new BoardViewProvider({
    extensionUri: context.extensionUri,
    coreManager,
    vscode: vsc,
  });
  context.subscriptions.push(
    vsc.window.registerWebviewViewProvider(
      BoardViewProvider.viewType,
      boardProvider as unknown as vscode.WebviewViewProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
      },
    ),
  );

  // 3. Status Bar Controller
  const statusBar = new StatusBarController({
    coreManager,
    vscode: vsc,
  });
  activeStatusBar = statusBar;
  context.subscriptions.push(statusBar);

  statusBar.setState('starting');
  // Connected, lost (reconnecting with backoff) or failed: the status bar follows the core connection.
  context.subscriptions.push({
    dispose: coreManager.onConnectionChange((s) => {
      if (s.state === 'connected') statusBar.setState('connected');
      else if (s.state === 'failed') statusBar.setState('error', s.error);
      else if (s.state === 'crashing') statusBar.setState('crashing', s.error);
      else statusBar.setState('reconnecting', s.state === 'reconnecting' ? `attempt ${s.attempt}` : undefined);
    }),
  });
  void coreManager
    .ensureConnected()
    .then((res) => {
      if (typeof res === 'object' && res && 'error' in res) {
        statusBar.setState('error', res.error);
      } else {
        statusBar.setState('connected');
      }
    })
    .catch((err: unknown) => statusBar.setState('error', err instanceof Error ? err.message : String(err)));

  // 3b. Native notifications: approve from the toast or click through to the board
  const notifications = new NotificationController({
    coreManager,
    vscode: vsc,
    isBoardVisible: () => boardProvider.isVisible(),
    revealBoard: (payload) => boardProvider.reveal(payload, { preserveFocus: false }),
    now: Date.now,
  });
  activeNotifications = notifications;
  context.subscriptions.push(notifications);

  // 4. Commands
  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.openBoard', async () => {
      // Also the status bar's click: after the core kept crashing, this is the manual retry.
      void coreManager.retry()?.catch(() => {});
      await vsc.commands.executeCommand('workbench.view.extension.orchestra');
      return true;
    }),
  );

  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.newTask', async () => {
      await vsc.commands.executeCommand('workbench.view.extension.orchestra');
      return true;
    }),
  );

  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.newTaskFromSelection', async () => {
      const editor = vsc.window.activeTextEditor;
      const selected =
        editor && editor.selection && !editor.selection.isEmpty
          ? editor.document.getText(editor.selection)
          : editor?.document.getText() ?? '';
      await vsc.commands.executeCommand('workbench.view.extension.orchestra');
      return selected;
    }),
  );

  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.checkAgents', async () => {
      try {
        const connection = await coreManager.ensureConnected();
        if (typeof connection === 'object') throw new Error(connection.error);
        const agents = await coreManager.call('agents.list', {});
        // An explicit check per agent: for `claude` this is what may start the one-time Claude Code download.
        const lines: string[] = [];
        for (const agent of agents) {
          const health = await coreManager.call('agents.check', { agentId: agent.id });
          lines.push(`${agent.id}: ${health.ready ? 'ready' : (health.detail ?? 'not ready')}`);
        }
        await vsc.window.showInformationMessage(
          `Orchestra: ${agents.length} agent(s) configured.${lines.length > 0 ? ` ${lines.join('; ')}` : ''}`,
        );
      } catch (err: unknown) {
        await vsc.window.showErrorMessage(
          `Orchestra: Failed to check agents: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.connectChatHosts', async () => {
      try {
        const preview = previewConnectChatHosts({ workspaceRoot });
        const changedFiles = preview.files.filter((f) => f.changed);

        if (changedFiles.length === 0) {
          await vsc.window.showInformationMessage(
            'Orchestra: All chat host configurations and agent instructions are already up to date.',
          );
          return;
        }

        const fileNames = changedFiles.map((f) => path.basename(f.path)).join(', ');
        const choice = await vsc.window.showInformationMessage(
          `Orchestra will update chat configurations in: ${fileNames}. Proceed?`,
          'Connect Chat Hosts',
          'Cancel',
        );

        if (choice === 'Connect Chat Hosts') {
          connectChatHosts({ workspaceRoot });
          await vsc.window.showInformationMessage(
            `Orchestra: Successfully connected chat hosts (${fileNames}) and installed CLI shim.`,
          );
        }
      } catch (err: unknown) {
        await vsc.window.showErrorMessage(
          `Orchestra: Failed to connect chat hosts: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  // 5. Copilot Chat Participant (graceful feature-detect)
  const participant = registerCopilotParticipant({
    vscode: vsc,
    coreManager,
  });
  if (participant) {
    context.subscriptions.push(participant);
  }

  // 6. Copilot LM Tools MCP Server Definition Provider (graceful feature-detect)
  const mcpProvider = registerMcpDefinitionProvider({
    vscode: vsc,
    workspaceRoot,
  });
  if (mcpProvider) {
    context.subscriptions.push(mcpProvider);
  }
}

export function deactivate(): void {
  activeStatusBar?.dispose();
  activeStatusBar = undefined;
  activeNotifications?.dispose();
  activeNotifications = undefined;
  activeCoreManager?.dispose();
  activeCoreManager = undefined;
}
