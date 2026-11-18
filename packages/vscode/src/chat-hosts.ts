import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

const INSTRUCTION_REGEX = /<!-- orchestra:begin -->[\s\S]*?<!-- orchestra:end -->\r?\n?/g;

export type InstallCliShimOptions = {
  shimDir?: string;
  targetExecutable?: string;
  targetArgs?: string[];
};

export function getDefaultShimPath(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Orchestra', 'bin', 'orchestra.cmd');
  }
  return path.join(os.homedir(), '.orchestra', 'bin', 'orchestra');
}

export function installCliShim(options: InstallCliShimOptions = {}): string {
  const isWindows = process.platform === 'win32';
  const shimDir =
    options.shimDir ??
    (isWindows
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Orchestra', 'bin')
      : path.join(os.homedir(), '.orchestra', 'bin'));

  mkdirSync(shimDir, { recursive: true });

  const shimFile = path.join(shimDir, isWindows ? 'orchestra.cmd' : 'orchestra');
  const exe = options.targetExecutable ?? process.execPath;
  const args = options.targetArgs ? options.targetArgs.join(' ') : '';

  if (isWindows) {
    const script = `@echo off\r\n"${exe}" ${args} %*\r\n`;
    writeFileSync(shimFile, script, { encoding: 'utf8' });
  } else {
    const script = `#!/bin/sh\nexec "${exe}" ${args} "$@"\n`;
    writeFileSync(shimFile, script, { encoding: 'utf8', mode: 0o755 });
    try {
      chmodSync(shimFile, 0o755);
    } catch {
      // ignore on systems where chmod is not applicable
    }
  }

  return shimFile;
}

export function injectOrchestraInstruction(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  let content = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';

  if (INSTRUCTION_REGEX.test(content)) {
    content = content.replace(INSTRUCTION_REGEX, ORCHESTRA_INSTRUCTIONS);
  } else {
    content = content.trimEnd();
    content = content ? `${content}\n\n${ORCHESTRA_INSTRUCTIONS}` : ORCHESTRA_INSTRUCTIONS;
  }

  writeFileSync(filePath, content, 'utf8');
}

export function removeOrchestraInstruction(filePath: string): void {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  const cleaned = content.replace(INSTRUCTION_REGEX, '').trimEnd();
  writeFileSync(filePath, cleaned ? `${cleaned}\n` : '', 'utf8');
}

export type ConnectChatHostsOptions = {
  workspaceRoot: string;
  shimPath?: string;
};

export type FileChangePreview = {
  path: string;
  exists: boolean;
  oldContent: string;
  newContent: string;
  changed: boolean;
};

export type ChatHostsPreview = {
  shimPath: string;
  files: FileChangePreview[];
};

export function previewConnectChatHosts(options: ConnectChatHostsOptions): ChatHostsPreview {
  const { workspaceRoot } = options;
  const shim = options.shimPath ?? getDefaultShimPath();
  const files: FileChangePreview[] = [];

  // 1. .mcp.json in workspaceRoot
  const mcpPath = path.join(workspaceRoot, '.mcp.json');
  let mcpOld = '';
  let mcpConfig: { mcpServers?: Record<string, { command: string; args: string[] }> } = {};
  if (existsSync(mcpPath)) {
    mcpOld = readFileSync(mcpPath, 'utf8');
    try {
      mcpConfig = JSON.parse(mcpOld);
    } catch {
      mcpConfig = {};
    }
  }
  const mergedMcp = {
    ...mcpConfig,
    mcpServers: {
      ...mcpConfig.mcpServers,
      orchestra: {
        command: shim,
        args: ['mcp'],
      },
    },
  };
  const mcpNew = JSON.stringify(mergedMcp, null, 2) + '\n';
  files.push({
    path: mcpPath,
    exists: existsSync(mcpPath),
    oldContent: mcpOld,
    newContent: mcpNew,
    changed: mcpOld !== mcpNew,
  });

  // 2. Guidelines in standard doc files
  const docs = [
    path.join(workspaceRoot, 'CLAUDE.md'),
    path.join(workspaceRoot, 'AGENTS.md'),
    path.join(workspaceRoot, '.github', 'copilot-instructions.md'),
  ];

  for (const doc of docs) {
    if (existsSync(doc)) {
      const oldDoc = readFileSync(doc, 'utf8');
      let newDoc: string;
      if (INSTRUCTION_REGEX.test(oldDoc)) {
        newDoc = oldDoc.replace(INSTRUCTION_REGEX, ORCHESTRA_INSTRUCTIONS);
      } else {
        const trimmed = oldDoc.trimEnd();
        newDoc = trimmed ? `${trimmed}\n\n${ORCHESTRA_INSTRUCTIONS}` : ORCHESTRA_INSTRUCTIONS;
      }
      files.push({
        path: doc,
        exists: true,
        oldContent: oldDoc,
        newContent: newDoc,
        changed: oldDoc !== newDoc,
      });
    }
  }

  return { shimPath: shim, files };
}

export function connectChatHosts(options: ConnectChatHostsOptions): void {
  const { workspaceRoot } = options;
  const shim = options.shimPath ?? installCliShim();

  // 1. .mcp.json in workspaceRoot
  const mcpPath = path.join(workspaceRoot, '.mcp.json');
  let mcpConfig: { mcpServers?: Record<string, { command: string; args: string[] }> } = {};
  if (existsSync(mcpPath)) {
    const raw = readFileSync(mcpPath, 'utf8');
    try {
      mcpConfig = JSON.parse(raw);
    } catch {
      // Backup corrupted or non-standard file before aborting or updating
      writeFileSync(`${mcpPath}.bak`, raw, 'utf8');
      throw new Error(`Failed to parse ${mcpPath}: invalid JSON. Backup created at ${mcpPath}.bak`);
    }
  }
  if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
  mcpConfig.mcpServers['orchestra'] = {
    command: shim,
    args: ['mcp'],
  };
  writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  // 2. Inject guidelines into standard doc files
  const docs = [
    path.join(workspaceRoot, 'CLAUDE.md'),
    path.join(workspaceRoot, 'AGENTS.md'),
    path.join(workspaceRoot, '.github', 'copilot-instructions.md'),
  ];

  for (const doc of docs) {
    if (existsSync(doc)) {
      injectOrchestraInstruction(doc);
    }
  }
}

export function disconnectChatHosts(options: { workspaceRoot: string }): void {
  const { workspaceRoot } = options;

  // 1. Remove from .mcp.json
  const mcpPath = path.join(workspaceRoot, '.mcp.json');
  if (existsSync(mcpPath)) {
    try {
      const mcpConfig = JSON.parse(readFileSync(mcpPath, 'utf8'));
      if (mcpConfig.mcpServers && mcpConfig.mcpServers['orchestra']) {
        delete mcpConfig.mcpServers['orchestra'];
        writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');
      }
    } catch {
      // ignore
    }
  }

  // 2. Remove instructions
  const docs = [
    path.join(workspaceRoot, 'CLAUDE.md'),
    path.join(workspaceRoot, 'AGENTS.md'),
    path.join(workspaceRoot, '.github', 'copilot-instructions.md'),
  ];

  for (const doc of docs) {
    if (existsSync(doc)) {
      removeOrchestraInstruction(doc);
    }
  }
}
