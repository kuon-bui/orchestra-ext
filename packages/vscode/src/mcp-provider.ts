import type * as vscode from 'vscode';

export type McpDefinitionProviderOptions = {
  vscode?: typeof vscode;
  workspaceRoot: string;
  /**
   * The core binary this extension runs (resolved like CoreManager does: setting, else the bundled one); undefined
   * when none is found. Asked each time VS Code wants the definitions, so a changed setting applies.
   */
  corePath: () => string | undefined;
  /** Extra environment for the server process (the machine-only `orchestra.coreEnv`). */
  env?: () => Record<string, string>;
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
        env?: Record<string, string | number | null>,
      ) => unknown;
    }
  );

  const provider = {
    // The core itself, not the `orchestra` shim: the shim may be missing, off PATH or from another core version.
    provideMcpServerDefinitions: () => {
      const core = options.corePath();
      if (!core) return [];
      const StdioDef =
        lm.McpStdioServerDefinition ??
        (class {
          readonly label: string;
          readonly command: string;
          readonly args: string[];
          readonly env?: Record<string, string | number | null>;
          constructor(label: string, command: string, args: string[], env?: Record<string, string | number | null>) {
            this.label = label;
            this.command = command;
            this.args = args;
            if (env) this.env = env;
          }
        });

      const env = options.env?.();
      const args = ['mcp', '--repo', options.workspaceRoot];
      return [
        env && Object.keys(env).length > 0
          ? new StdioDef('Orchestra', core, args, env)
          : new StdioDef('Orchestra', core, args),
      ];
    },
  };

  try {
    return lm.lm.registerMcpServerDefinitionProvider('orchestra', provider);
  } catch {
    // Graceful fallback: older VS Code or forks without manifest support
    return undefined;
  }
}
