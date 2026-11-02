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
});
