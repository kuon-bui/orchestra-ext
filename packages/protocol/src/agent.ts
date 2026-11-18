export type PromptInput = { text: string };

export type PermissionOption = {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
};

export type McpServerConfig = {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
};

export type AgentCapabilities = {
  loadSession: boolean;
  permissions: boolean;
  usage: boolean;
  streaming: boolean;
};

export type HealthStatus = {
  ready: boolean;
  installed: boolean;
  authenticated: boolean | 'unknown';
  version?: string;
  detail?: string;
  hint?: string;
  models?: string[];
  /**
   * Not ready yet, but launching the agent installs what is missing (the one-time Claude Code download). Selection
   * still offers the agent, so that a run can start it; that run waits for the install.
   */
  installOnLaunch?: boolean;
};

export type SessionMode = 'read_only' | 'edit' | 'full';

export type SessionOptions = {
  /** Absolute path to the worktree. */
  cwd: string;
  mode: SessionMode;
  mcpServers?: McpServerConfig[];
  model?: string;
  /** Permission mode to request via session/set_config_option for this session. */
  permissionMode?: import('./types.ts').PermissionMode;
};

export type ToolCallStatus = 'pending' | 'running' | 'done' | 'failed';
export type StopReason = 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal' | 'error';

export type AgentEvent =
  | { kind: 'message'; channel: 'answer' | 'thought'; text: string }
  | { kind: 'tool_call'; id: string; title: string; status: ToolCallStatus; paths?: string[] }
  | { kind: 'file_edit'; path: string; diff?: string }
  | { kind: 'terminal'; command: string; output?: string; exitCode?: number }
  | { kind: 'plan'; entries: { content: string; status: string }[] }
  | { kind: 'permission_request'; id: string; tool: string; detail: unknown; options: PermissionOption[] }
  | { kind: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { kind: 'model_changed'; model: string }
  | { kind: 'done'; stopReason: StopReason; finalText: string };
