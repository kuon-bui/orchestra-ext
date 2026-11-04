import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { CoreManager } from '../src/core-manager.ts';
import { OrchestraGitContentProvider } from '../src/diff-provider.ts';
import { MockUri } from './helpers/mock-vscode.ts';

describe('OrchestraGitContentProvider', () => {
  it('reads content at git ref via core RPC', async () => {
    const mockCoreManager = {
      call: async (method: string, params: unknown) => {
        if (method === 'file.readAtRef') {
          const p = params as { ref: string; path: string };
          expect(p.ref).toBe('orchestra/task-1');
          expect(p.path).toBe('src/index.ts');
          return { content: 'console.log("hello");\n' };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    };

    const provider = new OrchestraGitContentProvider(mockCoreManager as unknown as CoreManager);
    const uri = MockUri.parse('orchestra-git:/src/index.ts?ref=orchestra%2Ftask-1');

    const content = await provider.provideTextDocumentContent(uri as unknown as vscode.Uri);
    expect(content).toBe('console.log("hello");\n');
  });

  it('returns empty string when file.readAtRef fails (e.g. added or deleted file)', async () => {
    const mockCoreManager = {
      call: async () => {
        throw new Error('Path not found at ref');
      },
    };

    const provider = new OrchestraGitContentProvider(mockCoreManager as unknown as CoreManager);
    const uri = MockUri.parse('orchestra-git://main/src/deleted.ts');

    const content = await provider.provideTextDocumentContent(uri as unknown as vscode.Uri);
    expect(content).toBe('');
  });
});
