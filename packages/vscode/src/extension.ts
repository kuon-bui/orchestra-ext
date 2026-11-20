import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type * as vscode from 'vscode';
import { BoardViewProvider } from './board-provider.ts';
import { ChatHostDocuments, runChatHostsCommand } from './chat-hosts-command.ts';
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

/**
 * The create-form description for "New Task from Selection": the file and 1-based line(s), then the selected code
 * in a fenced block. Without a selection only the file and the cursor line.
 */
export function selectionDescription(input: {
  relPath: string;
  startLine: number;
  endLine: number;
  languageId?: string;
  text?: string;
}): string {
  const lines =
    input.endLine > input.startLine ? `${input.startLine + 1}-${input.endLine + 1}` : `${input.startLine + 1}`;
  const where = `${input.relPath}:${lines}`;
  if (!input.text) return where;
  const fence = '```';
  return [where, '', `${fence}${input.languageId ?? ''}`, input.text, fence].join('\n');
}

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
  const resolveCore = () => {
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
  };
  const coreManager =
    options.coreManager ??
    new CoreManager({
      workspaceRoot,
      clientName: vsc.env?.appName ?? 'Visual Studio Code',
      corePath: resolveCore,
      // The shared core may come from another window with an older bundle: say why some commands fail.
      onOlderCore: (notice) => void Promise.resolve(vsc.window.showWarningMessage(notice)).catch(() => {}),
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
      if (!editor) {
        await vsc.commands.executeCommand('workbench.view.extension.orchestra');
        return;
      }
      const selection = editor.selection;
      const description = selectionDescription({
        relPath: vsc.workspace.asRelativePath(editor.document.uri, false),
        startLine: selection.start.line,
        endLine: selection.end.line,
        languageId: editor.document.languageId,
        text: selection.isEmpty ? undefined : editor.document.getText(selection),
      });
      // The board opens its create form with this description (web-ui handles host.prefillTask).
      await boardProvider.notifyBoard('host.prefillTask', { description });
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

  // Chat assistants: the core writes the files (chatHosts.preview/apply); the diffs show virtual documents.
  const chatHostDocs = new ChatHostDocuments(vsc);
  context.subscriptions.push(
    vsc.workspace.registerTextDocumentContentProvider(
      ChatHostDocuments.scheme,
      chatHostDocs as unknown as vscode.TextDocumentContentProvider,
    ),
  );
  for (const [command, disconnect] of [
    ['orchestra.connectChatHosts', false],
    ['orchestra.disconnectChatHosts', true],
  ] as const) {
    context.subscriptions.push(
      vsc.commands.registerCommand(command, () =>
        runChatHostsCommand({ vscode: vsc, core: coreManager, docs: chatHostDocs, disconnect }),
      ),
    );
  }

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
    corePath: () => {
      const resolved = resolveCore();
      return resolved.ok ? resolved.path : undefined;
    },
    env: () => readMachineSettings(vsc).coreEnv,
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
