import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  connectChatHosts,
  disconnectChatHosts,
  injectOrchestraInstruction,
  installCliShim,
  previewConnectChatHosts,
  removeOrchestraInstruction,
} from '../src/chat-hosts.ts';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-chat-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('Chat Hosts Connector and Shim Installer', () => {
  it('installs CLI shim with correct path and executable permission/content', () => {
    const shimDir = path.join(tmpDir, 'bin');
    const shimPath = installCliShim({
      shimDir,
      targetExecutable: 'node',
      targetArgs: ['/path/to/main.ts'],
    });

    expect(existsSync(shimPath)).toBe(true);
    const content = readFileSync(shimPath, 'utf8');
    expect(content).toContain('main.ts');
  });

  it('injects and removes instruction block cleanly between markers', () => {
    const docPath = path.join(tmpDir, 'CLAUDE.md');
    writeFileSync(docPath, '# My Project\n\nExisting guidelines.\n');

    injectOrchestraInstruction(docPath);
    let updated = readFileSync(docPath, 'utf8');
    expect(updated).toContain('<!-- orchestra:begin -->');
    expect(updated).toContain('orchestra_create_task');
    expect(updated).toContain('<!-- orchestra:end -->');
    expect(updated).toContain('Existing guidelines.');

    // Injecting again is idempotent
    injectOrchestraInstruction(docPath);
    updated = readFileSync(docPath, 'utf8');
    const matches = updated.match(/<!-- orchestra:begin -->/g);
    expect(matches).toHaveLength(1);

    // Disconnecting removes the block completely
    removeOrchestraInstruction(docPath);
    const cleaned = readFileSync(docPath, 'utf8');
    expect(cleaned).not.toContain('<!-- orchestra:begin -->');
    expect(cleaned).toContain('Existing guidelines.');
  });

  it('configures Claude Code .mcp.json and disconnects cleanly', () => {
    const mcpJson = path.join(tmpDir, '.mcp.json');
    writeFileSync(mcpJson, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));

    connectChatHosts({
      workspaceRoot: tmpDir,
      shimPath: '/usr/local/bin/orchestra',
    });

    const parsed = JSON.parse(readFileSync(mcpJson, 'utf8'));
    expect(parsed.mcpServers.orchestra).toBeDefined();
    expect(parsed.mcpServers.orchestra.command).toBe('/usr/local/bin/orchestra');
    expect(parsed.mcpServers.other).toBeDefined();

    disconnectChatHosts({ workspaceRoot: tmpDir });
    const after = JSON.parse(readFileSync(mcpJson, 'utf8'));
    expect(after.mcpServers.orchestra).toBeUndefined();
    expect(after.mcpServers.other).toBeDefined();
  });

  it('previews proposed changes before connecting chat hosts', () => {
    const claudeMd = path.join(tmpDir, 'CLAUDE.md');
    writeFileSync(claudeMd, '# My Project\n');

    const preview = previewConnectChatHosts({
      workspaceRoot: tmpDir,
      shimPath: '/test/bin/orchestra',
    });

    expect(preview.shimPath).toBe('/test/bin/orchestra');
    expect(preview.files.length).toBeGreaterThanOrEqual(2);

    const mcpPreview = preview.files.find((f) => f.path.endsWith('.mcp.json'));
    expect(mcpPreview).toBeDefined();
    expect(mcpPreview?.changed).toBe(true);
    expect(mcpPreview?.newContent).toContain('/test/bin/orchestra');

    const claudePreview = preview.files.find((f) => f.path.endsWith('CLAUDE.md'));
    expect(claudePreview).toBeDefined();
    expect(claudePreview?.changed).toBe(true);
    expect(claudePreview?.newContent).toContain('<!-- orchestra:begin -->');
  });
});
