import type { ChatHostId } from '@orchestra/protocol';

/** Block inserted into instruction files; moved verbatim from the VS Code extension (P3.4). */
export const ORCHESTRA_INSTRUCTIONS = [
  '<!-- orchestra:begin -->',
  '## Orchestra',
  'This repo uses Orchestra (MCP server `orchestra`) to coordinate several coding agents.',
  '- Delegate large, multi-step, or review-worthy work: call `orchestra_create_task` with a short title and a self-contained description (goal, constraints, acceptance criteria) instead of doing it yourself. Make small, local edits directly.',
  "- Report progress from Orchestra, never from memory: `orchestra_get_status` for state and cost, `orchestra_get_plan`, `orchestra_get_review`, `orchestra_get_result`. Use `orchestra_list_tasks` if you don't know the task ID.",
  '- Do not approve a plan (`orchestra_approve_plan`), decide a result (`orchestra_decide`), or pause/cancel a task (`orchestra_control`) unless the user explicitly asked for that action. Show what you found and ask.',
  '- Merging is not possible over MCP. When work is ready, tell the user to merge from the Orchestra board or CLI.',
  '- When the user wants details, call `orchestra_open_in_board` with the task ID and the right `view` (`board`, `plan`, `timeline`, `diff`).',
  '<!-- orchestra:end -->',
  '',
].join('\n');

/** The MCP server entry written into project-scope files: a bare command, never a machine-specific path. */
export const ORCHESTRA_MCP_ENTRY = { command: 'orchestra', args: ['mcp'] } as const;

export type HostFiles = {
  mcp?: { path: string; serversKey: string };
  instructions: string[];
};

/**
 * Project-scope files of each chat host (paths repo-relative, forward slashes). Copilot for JetBrains reads the
 * repository-root `.mcp.json` since plugin 1.19.0, the same file as Claude Code (docs/decisions.md, P3.4).
 */
export const HOST_FILES: Record<ChatHostId, HostFiles> = {
  'claude-code': { mcp: { path: '.mcp.json', serversKey: 'mcpServers' }, instructions: ['CLAUDE.md'] },
  codex: { instructions: ['AGENTS.md'] },
  'copilot-vscode': { instructions: ['.github/copilot-instructions.md'] },
  'copilot-jetbrains': {
    mcp: { path: '.mcp.json', serversKey: 'mcpServers' },
    instructions: ['.github/copilot-instructions.md'],
  },
};

export const CHAT_HOST_IDS = Object.keys(HOST_FILES) as ChatHostId[];
