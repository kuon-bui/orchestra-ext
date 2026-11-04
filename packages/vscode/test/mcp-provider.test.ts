import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { registerMcpDefinitionProvider } from '../src/mcp-provider.ts';

describe('McpDefinitionProvider', () => {
  it('gracefully returns undefined when vscode.lm is not available (Antigravity IDE / Code-OSS)', () => {
    const mockVscode = {};

    const disposable = registerMcpDefinitionProvider({
      vscode: mockVscode as unknown as typeof vscode,
      workspaceRoot: '/test/repo',
    });

    expect(disposable).toBeUndefined();
  });

  it('registers MCP server definition provider when vscode.lm is available', async () => {
    let registeredId = '';
    let registeredProvider: {
      provideMcpServerDefinitions: () => Promise<Array<{ label: string; command: string; args: string[] }>>;
    } | undefined;

    const mockVscode = {
      McpStdioServerDefinition: class {
        readonly label: string;
        readonly command: string;
        readonly args: string[];
        constructor(label: string, command: string, args: string[]) {
          this.label = label;
          this.command = command;
          this.args = args;
        }
      },
      lm: {
        registerMcpServerDefinitionProvider: (id: string, provider: unknown) => {
          registeredId = id;
          registeredProvider = provider as typeof registeredProvider;
          return { dispose: () => {} };
        },
      },
    };

    const disposable = registerMcpDefinitionProvider({
      vscode: mockVscode as unknown as typeof vscode,
      workspaceRoot: '/test/repo',
      shimPath: '/custom/bin/orchestra',
    });

    expect(disposable).toBeDefined();
    expect(registeredId).toBe('orchestra');
    expect(registeredProvider).toBeDefined();

    const definitions = await registeredProvider!.provideMcpServerDefinitions();
    expect(definitions).toHaveLength(1);
    expect(definitions[0]?.label).toBe('Orchestra');
    expect(definitions[0]?.command).toBe('/custom/bin/orchestra');
    expect(definitions[0]?.args).toEqual(['mcp', '--repo', '/test/repo']);
  });
});
