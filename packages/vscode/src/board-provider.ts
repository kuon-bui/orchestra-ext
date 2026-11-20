import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type * as vscode from 'vscode';
import type { RpcMethodName, RpcParams, UiView } from '@orchestra/protocol';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { CoreManager } from './core-manager.ts';

export type BoardViewProviderOptions = {
  extensionUri: vscode.Uri;
  coreManager: CoreManager;
  vscode?: typeof vscode;
};

export type RevealPayload = { taskId: string; view?: UiView };

export class BoardViewProvider {
  public static readonly viewType = 'orchestra.board';

  private readonly extensionUri: vscode.Uri;
  private readonly coreManager: CoreManager;
  private readonly vscodeApi: typeof vscode;
  private view?: vscode.WebviewView;
  /** A reveal asked for before the board had loaded; it is delivered once the board talks to us. */
  private pendingReveal?: RevealPayload;
  /** Host notifications (e.g. `host.prefillTask`) waiting for the board to load, in order. */
  private pendingHost: { jsonrpc: '2.0'; method: string; params: unknown }[] = [];
  /** The current view's board script has sent a message, so it can take notifications. */
  private boardReady = false;

  constructor(options: BoardViewProviderOptions) {
    this.extensionUri = options.extensionUri;
    this.coreManager = options.coreManager;
    // Fallback to global vscode if not injected
    this.vscodeApi = options.vscode ?? (globalThis as unknown as { vscode: typeof vscode }).vscode;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.boardReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    // Forward incoming webview requests
    webviewView.webview.onDidReceiveMessage(async (message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      // The first message proves the board's script is running and can take events.
      if (this.view === webviewView) this.boardReady = true;
      this.flushPendingReveal();
      this.flushPendingHost();
      const msg = message as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };

      if (msg.jsonrpc !== '2.0' || msg.id === undefined || !msg.method) return;

      if (msg.method.startsWith('ide.')) {
        await this.handleIdeCommand(msg.id, msg.method, msg.params ?? {});
      } else {
        await this.handleCoreRpc(msg.id, msg.method as RpcMethodName, msg.params as RpcParams<RpcMethodName>);
      }
    });

    // Forward core events to webview
    const unsubEvent = this.coreManager.onEvent((event) => {
      void webviewView.webview.postMessage({
        jsonrpc: '2.0',
        method: 'event',
        params: event,
      });
    });

    // Handle ui.reveal_requested: keep the user's focus where it is. A failing reveal must not escape.
    const unsubReveal = this.coreManager.onRevealRequested((payload) => {
      void this.reveal(payload).catch(() => {});
    });

    // Tell the board whether the core is reachable: it shows a banner while not, and refetches on reconnect.
    // A core that keeps crashing is stopped: the board says so with the last error, and offers a retry.
    const postConnection = (params: { connected: boolean; crashed?: true; error?: string }) =>
      void Promise.resolve(webviewView.webview.postMessage({ jsonrpc: '2.0', method: 'connection', params })).catch(
        () => {},
      );
    if (!this.coreManager.isConnected()) postConnection({ connected: false });
    const unsubConnection = this.coreManager.onConnectionChange((s) =>
      postConnection(
        s.state === 'crashing'
          ? { connected: false, crashed: true, error: s.error }
          : { connected: s.state === 'connected' },
      ),
    );

    webviewView.onDidDispose?.(() => {
      unsubEvent();
      unsubReveal();
      unsubConnection();
      if (this.view === webviewView) {
        this.view = undefined;
        this.boardReady = false;
      }
    });
  }

  /** True when the board is on screen (the sidebar is open on it). False before the view ever resolved. */
  isVisible(): boolean {
    return this.view?.visible === true;
  }

  /**
   * Brings the board forward on a task and view. Without a resolved view it opens the Orchestra container,
   * which makes VS Code resolve it, and keeps the request until the board has loaded.
   */
  async reveal(payload: RevealPayload, options: { preserveFocus?: boolean } = {}): Promise<void> {
    const view = this.view;
    if (!view) {
      this.pendingReveal = payload;
      await this.vscodeApi.commands.executeCommand('workbench.view.extension.orchestra');
      return;
    }
    view.show?.(options.preserveFocus ?? true);
    this.postReveal(view, payload);
  }

  /**
   * Sends a host notification (a method the board handles, like `host.prefillTask`) and brings the board forward.
   * Until the board has loaded the notification waits, then goes out in order with the others.
   */
  async notifyBoard(method: string, params: unknown): Promise<void> {
    this.pendingHost.push({ jsonrpc: '2.0', method, params });
    const view = this.view;
    if (!view) {
      await this.vscodeApi.commands.executeCommand('workbench.view.extension.orchestra');
      return;
    }
    view.show?.(false);
    if (this.boardReady) this.flushPendingHost();
  }

  private flushPendingHost(): void {
    if (!this.view || !this.boardReady) return;
    const pending = this.pendingHost;
    this.pendingHost = [];
    for (const message of pending) this.postToWebview(message);
  }

  private flushPendingReveal(): void {
    const payload = this.pendingReveal;
    if (!payload || !this.view) return;
    this.pendingReveal = undefined;
    this.postReveal(this.view, payload);
  }

  private postReveal(view: vscode.WebviewView, payload: RevealPayload): void {
    void view.webview.postMessage({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 0,
        taskId: payload.taskId,
        type: 'ui.reveal_requested',
        ts: Date.now(),
        payload,
      },
    });
  }

  private async handleIdeCommand(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      let result: unknown = null;

      switch (method) {
        case 'ide.openFile': {
          const filePath = String(params['path'] ?? '');
          const line = typeof params['line'] === 'number' ? params['line'] : undefined;
          const workspaceRoot = this.getWorkspaceRoot();
          const targetPath = path.isAbsolute(filePath) ? filePath : path.join(workspaceRoot, filePath);
          const uri = this.vscodeApi.Uri.file(targetPath);
          await this.vscodeApi.commands.executeCommand('vscode.open', uri, {
            selection: line ? new this.vscodeApi.Range(line - 1, 0, line - 1, 0) : undefined,
          });
          break;
        }

        case 'ide.openDiff': {
          const filePath = String(params['path'] ?? '');
          const leftRef = String(params['leftRef'] ?? 'HEAD');
          const rightRef = String(params['rightRef'] ?? '');
          const title = String(params['title'] ?? `${filePath} (${leftRef} ↔ ${rightRef})`);

          const leftUri = this.vscodeApi.Uri.parse(
            `orchestra-git:/${filePath}?ref=${encodeURIComponent(leftRef)}`,
          );
          const rightUri = rightRef
            ? this.vscodeApi.Uri.parse(
                `orchestra-git:/${filePath}?ref=${encodeURIComponent(rightRef)}`,
              )
            : this.vscodeApi.Uri.file(path.join(this.getWorkspaceRoot(), filePath));

          await this.vscodeApi.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
          break;
        }

        case 'ide.notify': {
          const level = params['level'];
          const message = String(params['message'] ?? '');
          const actions = Array.isArray(params['actions']) ? (params['actions'] as string[]) : [];

          if (level === 'error') {
            result = await this.vscodeApi.window.showErrorMessage(message, ...actions);
          } else if (level === 'warn') {
            result = await this.vscodeApi.window.showWarningMessage(message, ...actions);
          } else {
            result = await this.vscodeApi.window.showInformationMessage(message, ...actions);
          }
          break;
        }

        case 'ide.retryCore': {
          // The board's Retry after the core kept crashing. The board refetches once the connection is reported.
          const retry = this.coreManager.retry();
          if (retry) void retry.catch(() => {});
          result = { retried: retry !== undefined };
          break;
        }

        case 'ide.getContext': {
          const workspaceRoot = this.getWorkspaceRoot();
          const activeDoc = this.vscodeApi.window.activeTextEditor?.document;
          const selectedCode = activeDoc ? activeDoc.getText() : undefined;

          result = {
            workspaceRoot,
            theme: 'dark',
            language: 'en',
            selectedCode,
          };
          break;
        }

        default:
          throw new Error(`Unknown IDE command "${method}"`);
      }

      this.postToWebview({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      this.postToWebview({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private async handleCoreRpc<M extends RpcMethodName>(
    id: string | number,
    method: M,
    params: RpcParams<M>,
  ): Promise<void> {
    try {
      // The board's first calls can arrive while activation is still starting the core: wait for it (the
      // attempt is shared), and answer with its error when the core cannot be reached.
      const connection = await this.coreManager.ensureConnected();
      if (typeof connection === 'object') throw new OrchestraError(ErrorCodes.InvalidState, connection.error);
      const result = await this.coreManager.call(method, params);
      this.postToWebview({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      if (err instanceof OrchestraError) {
        this.postToWebview({
          jsonrpc: '2.0',
          id,
          error: { code: err.code, message: err.message, data: err.data },
        });
      } else {
        this.postToWebview({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  private postToWebview(message: unknown): void {
    if (this.view) {
      void this.view.webview.postMessage(message);
    }
  }

  private getWorkspaceRoot(): string {
    const folders = this.vscodeApi.workspace.workspaceFolders;
    return folders && folders[0] ? folders[0].uri.fsPath : process.cwd();
  }

  public getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');

    const scriptUri = webview.asWebviewUri(
      this.vscodeApi.Uri.joinPath(this.extensionUri, 'dist', 'web-ui', 'assets', 'index.js'),
    );
    const styleUri = webview.asWebviewUri(
      this.vscodeApi.Uri.joinPath(this.extensionUri, 'dist', 'web-ui', 'assets', 'index.css'),
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>Orchestra</title>
</head>
<body class="bg-editor-bg text-editor-fg antialiased selection:bg-selection select-none">
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
