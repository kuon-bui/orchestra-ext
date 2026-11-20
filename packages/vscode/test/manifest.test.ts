import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8')
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l.length > 0 && !l.startsWith('#'));

/** The categories the Marketplace accepts (vsce validates against this list). */
const MARKETPLACE_CATEGORIES = [
  'AI',
  'Azure',
  'Chat',
  'Data Science',
  'Debuggers',
  'Education',
  'Extension Packs',
  'Formatters',
  'Keymaps',
  'Language Packs',
  'Linters',
  'Machine Learning',
  'Notebooks',
  'Other',
  'Programming Languages',
  'SCM Providers',
  'Snippets',
  'Testing',
  'Themes',
  'Visualization',
];

describe('extension manifest for the Marketplace (P2.19 R3)', () => {
  it('uses only Marketplace categories: AI, Chat, Other', () => {
    expect(pkg['categories']).toEqual(['AI', 'Chat', 'Other']);
    for (const c of pkg['categories'] as string[]) expect(MARKETPLACE_CATEGORIES).toContain(c);
  });

  it('is not marked private, and is MIT licensed', () => {
    expect(pkg).not.toHaveProperty('private');
    expect(pkg['license']).toBe('MIT');
  });

  it('has a 128x128 PNG icon that the VSIX includes', () => {
    expect(pkg['icon']).toBe('media/icon.png');
    const png = readFileSync(new URL('../media/icon.png', import.meta.url));
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
    // IHDR: width and height, big-endian, at bytes 16 and 20.
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
    for (const pattern of ignore) {
      expect(pattern.startsWith('media') || pattern === '*.png' || pattern === '**/*.png', pattern).toBe(false);
    }
  });

  it('keeps engines.vscode at ^1.90.0: the MCP provider is feature-detected instead', () => {
    expect((pkg['engines'] as Record<string, string>)['vscode']).toBe('^1.90.0');
  });
});

describe('chat assistant commands (P3.6)', () => {
  it('contributes orchestra.disconnectChatHosts', () => {
    const contributes = pkg['contributes'] as { commands: { command: string; title: string }[] };
    const ids = contributes.commands.map((c) => c.command);
    expect(ids).toEqual(expect.arrayContaining(['orchestra.connectChatHosts', 'orchestra.disconnectChatHosts']));
    expect(pkg['activationEvents']).toEqual(expect.arrayContaining(['onCommand:orchestra.disconnectChatHosts']));
  });
});
