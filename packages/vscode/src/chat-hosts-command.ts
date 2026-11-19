import path from 'node:path';
import type * as vscode from 'vscode';
import type { ChatHostId, RpcMethodName, RpcParams, RpcResult } from '@orchestra/protocol';
import { CLIENT_VERSION } from './core-manager.ts';
import type { EnsureConnectedResult } from './core-manager.ts';
import { olderCoreNotice } from './core-version.ts';

/** JSON-RPC MethodNotFound: an older core that has no chatHosts.* methods. */
const METHOD_NOT_FOUND = -32601;

const HOSTS: { id: ChatHostId; label: string; detail: string }[] = [
  { id: 'claude-code', label: 'Claude Code', detail: '.mcp.json and CLAUDE.md' },
  { id: 'codex', label: 'Codex', detail: 'AGENTS.md (instructions only)' },
  { id: 'copilot-vscode', label: 'GitHub Copilot in VS Code', detail: '.github/copilot-instructions.md' },
  {
    id: 'copilot-jetbrains',
    label: 'GitHub Copilot in JetBrains IDEs',
    detail: '.mcp.json and .github/copilot-instructions.md',
  },
];

/** Preselected when connecting from VS Code (spec §5.2). */
const VSCODE_HOSTS: ChatHostId[] = ['claude-code', 'codex', 'copilot-vscode'];

/** The part of CoreManager the command uses. */
export type ChatHostsCore = {
  ensureConnected(): Promise<EnsureConnectedResult>;
  getCoreVersion(): string | undefined;
  call<M extends RpcMethodName>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
};

/**
 * Read-only virtual documents holding the before/after contents shown in `vscode.diff`. URIs are
 * `orchestra-chat-hosts:/<n>/<before|after>/<repo-relative path>`; each preview gets a new `n`.
 */
export class ChatHostDocuments {
  static readonly scheme = 'orchestra-chat-hosts';
  private readonly contents = new Map<string, string>();
  private generation = 0;

  private readonly vsc: typeof vscode;

  constructor(vsc: typeof vscode) {
    this.vsc = vsc;
  }

  /** Drops the previous preview's documents and returns a new generation number. */
  next(): number {
    this.contents.clear();
    return ++this.generation;
  }

  set(generation: number, side: 'before' | 'after', relPath: string, content: string): vscode.Uri {
    const uriPath = `/${generation}/${side}/${relPath}`;
    this.contents.set(uriPath, content);
    return this.vsc.Uri.parse(`${ChatHostDocuments.scheme}:${uriPath}`);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? '';
  }
}

function errorText(err: unknown, core: ChatHostsCore): string {
  const code = (err as { code?: unknown }).code;
  const version = core.getCoreVersion();
  if (code === METHOD_NOT_FOUND && version) {
    return (
      olderCoreNotice(version, CLIENT_VERSION) ?? `Orchestra core v${version} does not support this command.`
    );
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * "Connect with Chat Assistants" (or with `disconnect`, "Disconnect Chat Assistants"): pick hosts, preview the
 * file changes in the core, show each changed file as a diff, confirm in a modal, then apply with the preview's
 * hashes so a file edited in between is refused by the core.
 */
export async function runChatHostsCommand(options: {
  vscode: typeof vscode;
  core: ChatHostsCore;
  docs: ChatHostDocuments;
  disconnect: boolean;
}): Promise<void> {
  const { vscode: vsc, core, docs, disconnect } = options;
  const verb = disconnect ? 'disconnect' : 'connect';
  try {
    const connection = await core.ensureConnected();
    if (typeof connection === 'object') throw new Error(connection.error);

    const picked = await vsc.window.showQuickPick(
      HOSTS.map((h) => ({ id: h.id, label: h.label, detail: h.detail, picked: VSCODE_HOSTS.includes(h.id) })),
      {
        canPickMany: true,
        title: disconnect
          ? 'Orchestra: Disconnect Chat Assistants'
          : 'Orchestra: Connect with Chat Assistants',
        placeHolder: 'Chat assistants to set up in this repository',
      },
    );
    const hosts = (picked ?? []).map((p) => p.id);
    if (hosts.length === 0) return;

    const preview = await core.call('chatHosts.preview', { scope: 'project', hosts, disconnect });
    const changed = preview.files.filter((f) => f.changed);
    if (changed.length === 0) {
      await vsc.window.showInformationMessage(
        disconnect
          ? 'Orchestra: Nothing to remove, these chat assistants are not set up in this repository.'
          : 'Orchestra: Chat assistant files are already up to date.',
      );
      return;
    }

    const generation = docs.next();
    for (const file of changed) {
      const left = docs.set(generation, 'before', file.path, file.before ?? '');
      const right = docs.set(generation, 'after', file.path, file.after ?? '');
      const state = file.before === null ? 'new file' : file.after === null ? 'removed' : 'changes';
      await vsc.commands.executeCommand('vscode.diff', left, right, `${file.path} (Orchestra: ${state})`);
    }

    const shimDir = path.dirname(preview.shim.path);
    const detail = [
      `Files: ${changed.map((f) => f.path).join(', ')}`,
      ...(!disconnect && !preview.shim.onPath
        ? [`Add ${shimDir} to PATH so assistants can start "orchestra".`]
        : []),
    ].join('\n\n');
    const choice = await vsc.window.showInformationMessage(
      disconnect
        ? `Orchestra will remove itself from ${changed.length} file(s).`
        : `Orchestra will update ${changed.length} file(s) for the selected chat assistants.`,
      { modal: true, detail },
      'Apply',
    );
    if (choice !== 'Apply') return;

    const result = await core.call('chatHosts.apply', {
      scope: 'project',
      hosts,
      disconnect,
      expected: preview.files.map((f) => ({ path: f.path, beforeHash: f.beforeHash })),
    });
    const shimNote =
      result.shim?.status === 'locked'
        ? ' The orchestra command is in use; it will be updated next time.'
        : result.shim && !result.shim.onPath
          ? ` Add ${path.dirname(result.shim.path)} to PATH so assistants can start "orchestra".`
          : '';
    await vsc.window.showInformationMessage(
      `Orchestra: ${disconnect ? 'Disconnected' : 'Connected'} (${result.written.join(', ') || 'no files changed'}).${shimNote}`,
    );
  } catch (err: unknown) {
    await vsc.window.showErrorMessage(
      `Orchestra: Failed to ${verb} chat assistants: ${errorText(err, core)}`,
    );
  }
}
