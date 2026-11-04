import type * as vscode from 'vscode';
import { BoardViewProvider } from './board-provider.ts';
import { connectChatHosts } from './chat-hosts.ts';
import { registerCopilotParticipant } from './copilot-participant.ts';
import { CoreManager } from './core-manager.ts';
import { OrchestraGitContentProvider } from './diff-provider.ts';
import { registerMcpDefinitionProvider } from './mcp-provider.ts';
import { StatusBarController } from './status-bar.ts';

export type ActivateOptions = {
  vscode?: typeof vscode;
  coreManager?: CoreManager;
};

let activeCoreManager: CoreManager | undefined;
let activeStatusBar: StatusBarController | undefined;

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

  const coreManager = options.coreManager ?? new CoreManager({ workspaceRoot });
  activeCoreManager = coreManager;
  void coreManager.tryAutoConnect();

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

  // 4. Commands
  context.subscriptions.push(
    vsc.commands.registerCommand('orchestra.openBoard', async () => {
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
        const agents = await coreManager.call('agents.list', {});
        await vsc.window.showInformationMessage(
          `Orchestra: ${agents.length} agent(s) configured.`,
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
        connectChatHosts({ workspaceRoot });
        await vsc.window.showInformationMessage(
          'Orchestra: Successfully connected chat hosts and installed CLI shim.',
        );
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
  activeCoreManager?.dispose();
  activeCoreManager = undefined;
}
