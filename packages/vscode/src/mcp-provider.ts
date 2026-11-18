import type * as vscode from 'vscode';
import { getDefaultShimPath } from './chat-hosts.ts';

export type McpDefinitionProviderOptions = {
  vscode?: typeof vscode;
  workspaceRoot: string;
  shimPath?: string;
};

export function registerMcpDefinitionProvider(
  options: McpDefinitionProviderOptions,
): vscode.Disposable | undefined {
  const vsc = options.vscode ?? (globalThis as unknown as { vscode: typeof vscode }).vscode;

  // Feature detection instead of a higher engines.vscode: lm.registerMcpServerDefinitionProvider only exists in newer
  // hosts (about 1.101), while the manifest allows ^1.90.0. Without it activation goes on with no MCP provider.
  if (
    !vsc ||
    typeof (vsc as unknown as { lm?: { registerMcpServerDefinitionProvider?: unknown } }).lm
      ?.registerMcpServerDefinitionProvider !== 'function'
  ) {
    return undefined;
  }

  const lm = (
    vsc as unknown as {
      lm: {
        registerMcpServerDefinitionProvider: (
          id: string,
          provider: {
            provideMcpServerDefinitions: (
              token?: unknown,
            ) => Promise<unknown[]> | unknown[];
          },
        ) => vscode.Disposable;
      };
      McpStdioServerDefinition?: new (
        label: string,
        command: string,
        args: string[],
      ) => unknown;
    }
  );

  const shim = options.shimPath ?? getDefaultShimPath();
  const provider = {
    provideMcpServerDefinitions: () => {
      const StdioDef =
        lm.McpStdioServerDefinition ??
        (class {
          readonly label: string;
          readonly command: string;
          readonly args: string[];
          constructor(label: string, command: string, args: string[]) {
            this.label = label;
            this.command = command;
            this.args = args;
          }
        });

      return [new StdioDef('Orchestra', shim, ['mcp', '--repo', options.workspaceRoot])];
    },
  };

  try {
    return lm.lm.registerMcpServerDefinitionProvider('orchestra', provider);
  } catch {
    // Graceful fallback: older VS Code or forks without manifest support
    return undefined;
  }
}
