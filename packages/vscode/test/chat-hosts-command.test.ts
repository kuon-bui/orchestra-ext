import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { ChatHostFileChange, RpcMethodName } from '@orchestra/protocol';
import { OrchestraError } from '@orchestra/protocol';
import { ChatHostDocuments, runChatHostsCommand } from '../src/chat-hosts-command.ts';
import type { ChatHostsCore } from '../src/chat-hosts-command.ts';
import { MockUri } from './helpers/mock-vscode.ts';

type QuickPickItem = { label: string; id: string; picked?: boolean };

function setup(
  options: {
    files?: ChatHostFileChange[];
    onPath?: boolean;
    pick?: (items: QuickPickItem[]) => QuickPickItem[] | undefined;
    confirm?: string | undefined;
    fail?: (method: RpcMethodName) => Error | undefined;
    coreVersion?: string;
  } = {},
) {
  const calls: { method: string; params: unknown }[] = [];
  const executed: { command: string; args: unknown[] }[] = [];
  const messages: { level: string; message: string; items: unknown[] }[] = [];
  let pickedItems: QuickPickItem[] = [];
  const files: ChatHostFileChange[] = options.files ?? [
    {
      path: '.mcp.json',
      hosts: ['claude-code'],
      before: null,
      after: '{}\n',
      changed: true,
      beforeHash: '',
    },
    {
      path: 'AGENTS.md',
      hosts: ['codex'],
      before: '# A\n',
      after: '# A\n\nblock',
      changed: true,
      beforeHash: 'h-agents',
    },
    {
      path: 'CLAUDE.md',
      hosts: ['claude-code'],
      before: '# C\n',
      after: '# C\n',
      changed: false,
      beforeHash: 'h-claude',
    },
  ];
  const shimPath = '/home/u/.orchestra/bin/orchestra';

  const core: ChatHostsCore = {
    ensureConnected: async () => 'connected',
    getCoreVersion: () => options.coreVersion,
    call: (async (method: RpcMethodName, params: unknown) => {
      calls.push({ method, params });
      const err = options.fail?.(method);
      if (err) throw err;
      if (method === 'chatHosts.preview')
        return { files, shim: { path: shimPath, onPath: options.onPath ?? true } };
      if (method === 'chatHosts.apply') {
        return {
          written: files.filter((f) => f.changed).map((f) => f.path),
          shim: { path: shimPath, status: 'written', onPath: options.onPath ?? true },
        };
      }
      return null;
    }) as ChatHostsCore['call'],
  };

  const vsc = {
    Uri: MockUri,
    window: {
      showQuickPick: async (items: QuickPickItem[]) => {
        pickedItems = items;
        return options.pick ? options.pick(items) : items.filter((i) => i.picked);
      },
      showInformationMessage: async (message: string, ...items: unknown[]) => {
        messages.push({ level: 'info', message, items });
        const isModal = typeof items[0] === 'object';
        return isModal ? ('confirm' in options ? options.confirm : 'Apply') : undefined;
      },
      showWarningMessage: async (message: string, ...items: unknown[]) => {
        messages.push({ level: 'warn', message, items });
        return 'confirm' in options ? options.confirm : 'Apply';
      },
      showErrorMessage: async (message: string, ...items: unknown[]) => {
        messages.push({ level: 'error', message, items });
        return undefined;
      },
    },
    commands: {
      executeCommand: async (command: string, ...args: unknown[]) => {
        executed.push({ command, args });
        return undefined;
      },
    },
  };

  const docs = new ChatHostDocuments(vsc as unknown as typeof vscode);
  const run = (disconnect = false) =>
    runChatHostsCommand({ vscode: vsc as unknown as typeof vscode, core, docs, disconnect });
  return { run, calls, executed, messages, docs, picked: () => pickedItems };
}

describe('runChatHostsCommand', () => {
  it('connect preselects the VS Code hosts and applies with the preview hashes', async () => {
    const t = setup();
    await t.run();

    const items = t.picked();
    expect(items.map((i) => i.id)).toEqual(['claude-code', 'codex', 'copilot-vscode', 'copilot-jetbrains']);
    expect(items.filter((i) => i.picked).map((i) => i.id)).toEqual([
      'claude-code',
      'codex',
      'copilot-vscode',
    ]);

    expect(t.calls[0]).toEqual({
      method: 'chatHosts.preview',
      params: { scope: 'project', hosts: ['claude-code', 'codex', 'copilot-vscode'], disconnect: false },
    });
    expect(t.calls[1]).toEqual({
      method: 'chatHosts.apply',
      params: {
        scope: 'project',
        hosts: ['claude-code', 'codex', 'copilot-vscode'],
        disconnect: false,
        expected: [
          { path: '.mcp.json', beforeHash: '' },
          { path: 'AGENTS.md', beforeHash: 'h-agents' },
          { path: 'CLAUDE.md', beforeHash: 'h-claude' },
        ],
      },
    });
  });

  it('opens one diff per changed file with the before and after contents', async () => {
    const t = setup();
    await t.run();
    const diffs = t.executed.filter((e) => e.command === 'vscode.diff');
    expect(diffs).toHaveLength(2);
    const [left, right, title] = diffs[1]!.args as [MockUri, MockUri, string];
    expect(t.docs.provideTextDocumentContent(left as unknown as vscode.Uri)).toBe('# A\n');
    expect(t.docs.provideTextDocumentContent(right as unknown as vscode.Uri)).toBe('# A\n\nblock');
    expect(title).toContain('AGENTS.md');
    // A file that does not exist yet diffs against an empty document.
    const [newLeft] = diffs[0]!.args as [MockUri];
    expect(t.docs.provideTextDocumentContent(newLeft as unknown as vscode.Uri)).toBe('');
  });

  it('asks in a modal and applies nothing when the user cancels', async () => {
    const t = setup({ confirm: undefined });
    await t.run();
    expect(t.calls.map((c) => c.method)).toEqual(['chatHosts.preview']);
  });

  it('applies nothing when no host is picked', async () => {
    const t = setup({ pick: () => [] });
    await t.run();
    expect(t.calls).toEqual([]);
  });

  it('says so and applies nothing when every file is up to date', async () => {
    const t = setup({
      files: [
        {
          path: 'CLAUDE.md',
          hosts: ['claude-code'],
          before: 'x',
          after: 'x',
          changed: false,
          beforeHash: 'h',
        },
      ],
    });
    await t.run();
    expect(t.calls.map((c) => c.method)).toEqual(['chatHosts.preview']);
    expect(t.messages.at(-1)?.message).toContain('up to date');
  });

  it('connect shows the PATH warning when the shim dir is not on PATH', async () => {
    const t = setup({ onPath: false });
    await t.run();
    const confirm = t.messages.find((m) => typeof m.items[0] === 'object');
    const detail = (confirm?.items[0] as { detail?: string }).detail ?? '';
    expect(`${confirm?.message}\n${detail}`).toContain(
      'Add /home/u/.orchestra/bin to PATH so assistants can start "orchestra"',
    );
  });

  it('connect does not warn about PATH when the shim dir is on PATH', async () => {
    const t = setup({ onPath: true });
    await t.run();
    expect(JSON.stringify(t.messages)).not.toContain('to PATH');
  });

  it('disconnect sends disconnect true', async () => {
    const t = setup();
    await t.run(true);
    expect(t.calls.map((c) => [c.method, (c.params as { disconnect: boolean }).disconnect])).toEqual([
      ['chatHosts.preview', true],
      ['chatHosts.apply', true],
    ]);
    expect(JSON.stringify(t.messages)).not.toContain('to PATH');
  });

  it('MethodNotFound from chatHosts shows the older-core notice', async () => {
    const t = setup({
      coreVersion: '0.1.0',
      fail: (m) =>
        m === 'chatHosts.preview'
          ? new OrchestraError(-32601 as never, 'Method not found: chatHosts.preview')
          : undefined,
    });
    await t.run();
    const error = t.messages.find((m) => m.level === 'error');
    expect(error?.message).toContain('Orchestra core v0.1.0 is older than this extension');
  });

  it('shows a conflict from apply as an error', async () => {
    const t = setup({
      fail: (m) =>
        m === 'chatHosts.apply'
          ? new OrchestraError(-32006 as never, 'changed since the preview: AGENTS.md')
          : undefined,
    });
    await t.run();
    expect(t.messages.find((m) => m.level === 'error')?.message).toContain(
      'changed since the preview: AGENTS.md',
    );
  });
});
