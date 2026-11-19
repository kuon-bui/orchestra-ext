import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ORCHESTRA_INSTRUCTIONS } from './hosts.ts';
import { applyChatHosts, previewChatHosts } from './plan.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'orchestra-chat-hosts-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function put(rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function read(rel: string): string {
  return readFileSync(path.join(root, rel), 'utf8');
}

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function expectedOf(files: { path: string; beforeHash: string }[]) {
  return files.map((f) => ({ path: f.path, beforeHash: f.beforeHash }));
}

function caught(fn: () => unknown): OrchestraError {
  try {
    fn();
  } catch (err) {
    if (err instanceof OrchestraError) return err;
    throw err;
  }
  throw new Error('expected an OrchestraError');
}

describe('previewChatHosts / applyChatHosts', () => {
  it('claude-code adds orchestra to .mcp.json and keeps other servers', () => {
    put(
      '.mcp.json',
      JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } }, extra: 1 }, null, 2),
    );

    const files = previewChatHosts(root, ['claude-code'], false);
    const mcp = files.find((f) => f.path === '.mcp.json');
    expect(mcp?.hosts).toEqual(['claude-code']);
    expect(mcp?.changed).toBe(true);

    applyChatHosts(root, ['claude-code'], false, expectedOf(files));
    const written = JSON.parse(read('.mcp.json'));
    expect(written.extra).toBe(1);
    expect(written.mcpServers.other).toEqual({ command: 'x', args: [] });
    expect(written.mcpServers.orchestra).toBeDefined();
  });

  it('mcp entry uses bare orchestra with args [mcp]', () => {
    const files = previewChatHosts(root, ['claude-code'], false);
    const mcp = files.find((f) => f.path === '.mcp.json');
    expect(mcp?.before).toBeNull();
    expect(mcp?.beforeHash).toBe('');
    expect(JSON.parse(mcp?.after ?? '{}')).toEqual({
      mcpServers: { orchestra: { command: 'orchestra', args: ['mcp'] } },
    });
  });

  it('copilot-jetbrains shares the repository-root .mcp.json and never touches .github/mcp.json', () => {
    put('.github/copilot-instructions.md', '# Copilot\n');
    const files = previewChatHosts(root, ['claude-code', 'copilot-jetbrains'], false);
    expect(files.map((f) => f.path).sort()).toEqual(['.github/copilot-instructions.md', '.mcp.json']);
    expect(files.find((f) => f.path === '.mcp.json')?.hosts).toEqual(['claude-code', 'copilot-jetbrains']);

    applyChatHosts(root, ['claude-code', 'copilot-jetbrains'], false, expectedOf(files));
    expect(existsSync(path.join(root, '.github', 'mcp.json'))).toBe(false);
  });

  it('only selected hosts are touched (codex and copilot-vscode write no MCP file)', () => {
    put('CLAUDE.md', '# Claude\n');
    put('AGENTS.md', '# Agents\n');
    const files = previewChatHosts(root, ['codex', 'copilot-vscode'], false);
    expect(files.map((f) => f.path)).toEqual(['AGENTS.md']);
  });

  it('instructions go only into existing files', () => {
    put('CLAUDE.md', '# Claude\n\nExisting rules.\n');
    const files = previewChatHosts(root, ['claude-code', 'codex', 'copilot-vscode'], false);
    expect(files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'CLAUDE.md']);

    const written = applyChatHosts(
      root,
      ['claude-code', 'codex', 'copilot-vscode'],
      false,
      expectedOf(files),
    );
    expect(written.sort()).toEqual(['.mcp.json', 'CLAUDE.md']);
    expect(read('CLAUDE.md')).toBe(`# Claude\n\nExisting rules.\n\n${ORCHESTRA_INSTRUCTIONS}`);
    expect(existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
    expect(existsSync(path.join(root, '.github', 'copilot-instructions.md'))).toBe(false);
  });

  it('a second connect changes nothing', () => {
    put('CLAUDE.md', '# Claude\n');
    applyChatHosts(root, ['claude-code'], false, expectedOf(previewChatHosts(root, ['claude-code'], false)));
    const again = previewChatHosts(root, ['claude-code'], false);
    expect(again.every((f) => !f.changed)).toBe(true);
  });

  it('keeps CRLF line endings of an existing instructions file', () => {
    put('AGENTS.md', '# Agents\r\n');
    const [file] = previewChatHosts(root, ['codex'], false);
    expect(file?.after).toBe(`# Agents\r\n\r\n${ORCHESTRA_INSTRUCTIONS.replace(/\n/g, '\r\n')}`);
  });

  it('disconnect removes the orchestra server and the marked block only', () => {
    put(
      '.mcp.json',
      JSON.stringify({
        mcpServers: { other: { command: 'x' }, orchestra: { command: 'orchestra', args: ['mcp'] } },
      }),
    );
    put('CLAUDE.md', `# Claude\n\nKeep me.\n\n${ORCHESTRA_INSTRUCTIONS}\nAfter.\n`);

    const files = previewChatHosts(root, ['claude-code'], true);
    applyChatHosts(root, ['claude-code'], true, expectedOf(files));

    expect(JSON.parse(read('.mcp.json'))).toEqual({ mcpServers: { other: { command: 'x' } } });
    expect(read('CLAUDE.md')).toBe('# Claude\n\nKeep me.\n\nAfter.\n');
  });

  it('disconnect leaves files without orchestra untouched and creates nothing', () => {
    put('CLAUDE.md', '# Claude  \n\n\n');
    const files = previewChatHosts(root, ['claude-code'], true);
    expect(files.every((f) => !f.changed)).toBe(true);
    expect(applyChatHosts(root, ['claude-code'], true, expectedOf(files))).toEqual([]);
    expect(existsSync(path.join(root, '.mcp.json'))).toBe(false);
    expect(read('CLAUDE.md')).toBe('# Claude  \n\n\n');
  });

  it('apply refuses when a file changed since preview and writes nothing', () => {
    put('CLAUDE.md', '# Claude\n');
    put('AGENTS.md', '# Agents\n');
    const files = previewChatHosts(root, ['claude-code', 'codex'], false);
    put('AGENTS.md', '# Agents, edited by the user\n');

    const err = caught(() => applyChatHosts(root, ['claude-code', 'codex'], false, expectedOf(files)));
    expect(err.code).toBe(ErrorCodes.VersionConflict);
    expect(err.message).toContain('AGENTS.md');
    expect(read('CLAUDE.md')).toBe('# Claude\n');
    expect(existsSync(path.join(root, '.mcp.json'))).toBe(false);
  });

  it('apply refuses a changed file that the caller did not preview', () => {
    put('CLAUDE.md', '# Claude\n');
    const err = caught(() => applyChatHosts(root, ['claude-code'], false, []));
    expect(err.code).toBe(ErrorCodes.VersionConflict);
    expect(existsSync(path.join(root, '.mcp.json'))).toBe(false);
  });

  it('apply refuses malformed .mcp.json without writing', () => {
    const broken = '{ "mcpServers": ';
    put('.mcp.json', broken);
    put('CLAUDE.md', '# Claude\n');

    expect(caught(() => previewChatHosts(root, ['claude-code'], false)).code).toBe(ErrorCodes.InvalidParams);
    const err = caught(() =>
      applyChatHosts(root, ['claude-code'], false, [
        { path: '.mcp.json', beforeHash: sha(broken) },
        { path: 'CLAUDE.md', beforeHash: sha('# Claude\n') },
      ]),
    );
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toContain('.mcp.json');
    expect(read('.mcp.json')).toBe(broken);
    expect(read('CLAUDE.md')).toBe('# Claude\n');
  });

  it('refuses a .mcp.json whose servers key is not an object', () => {
    put('.mcp.json', JSON.stringify({ mcpServers: [] }));
    expect(caught(() => previewChatHosts(root, ['claude-code'], false)).code).toBe(ErrorCodes.InvalidParams);
  });

  it('rejects unknown hosts', () => {
    expect(caught(() => previewChatHosts(root, ['vim' as never], false)).code).toBe(ErrorCodes.InvalidParams);
  });
});
