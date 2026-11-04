import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreManager } from '../src/core-manager.ts';
import { registerCopilotParticipant } from '../src/copilot-participant.ts';

describe('Copilot Chat Participant', () => {
  it('gracefully returns undefined when vscode.chat is not available (Antigravity IDE / Code-OSS)', () => {
    const mockVscode = {
      // No chat namespace
    };

    const participant = registerCopilotParticipant({
      vscode: mockVscode as unknown as typeof vscode,
      coreManager: {} as unknown as CoreManager,
    });

    expect(participant).toBeUndefined();
  });

  it('registers participant when vscode.chat.createChatParticipant is available', () => {
    let registeredName = '';
    const mockVscode = {
      chat: {
        createChatParticipant: (id: string, handler: unknown) => {
          registeredName = id;
          return { id, handler, dispose: () => {} };
        },
      },
    };

    const participant = registerCopilotParticipant({
      vscode: mockVscode as unknown as typeof vscode,
      coreManager: {} as unknown as CoreManager,
    });

    expect(participant).toBeDefined();
    expect(registeredName).toBe('orchestra');
  });

  it('handles /watch command by streaming task state and providing board link', async () => {
    let chatHandler:
      | ((
          req: { command?: string; prompt: string },
          ctx: unknown,
          res: { markdown: (text: string) => void },
          token: { isCancellationRequested: boolean },
        ) => Promise<void>)
      | undefined;
    const mockVscode = {
      chat: {
        createChatParticipant: (_id: string, handler: unknown) => {
          chatHandler = handler as typeof chatHandler;
          return { dispose: () => {} };
        },
      },
    };

    const mockCoreManager = {
      call: async (method: string, params: unknown) => {
        if (method === 'task.get') {
          const { taskId } = params as { taskId: string };
          return {
            task: { id: taskId, title: 'Watched Task', state: 'awaiting_user_review', integrationBranch: 'orchestra/t-1' },
            subtasks: [{ id: 's1', key: 'S1', state: 'merged', title: 'Subtask 1' }],
            plans: [],
          };
        }
        return {};
      },
      onEvent: () => () => {},
    };

    registerCopilotParticipant({
      vscode: mockVscode as unknown as typeof vscode,
      coreManager: mockCoreManager as unknown as CoreManager,
    });

    const markdownChunks: string[] = [];
    const response = {
      markdown: (text: string) => markdownChunks.push(text),
    };
    const token = { isCancellationRequested: false };

    await chatHandler!({ command: 'watch', prompt: 't-1' }, {}, response, token);

    const fullOutput = markdownChunks.join('\n');
    expect(fullOutput).toContain('Watched Task');
    expect(fullOutput).toContain('awaiting_user_review');
    expect(fullOutput).toContain('command:orchestra.openBoard');

    // Without taskId:
    const emptyChunks: string[] = [];
    await chatHandler!(
      { command: 'watch', prompt: '' },
      {},
      { markdown: (t: string) => emptyChunks.push(t) },
      token,
    );
    expect(emptyChunks.join('\n')).toContain('Vui lòng cung cấp taskId');
  });
});
