import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readJson(rel: string) {
  return JSON.parse(readFileSync(path.join(rootDir, rel), 'utf8'));
}

describe('release config and conventions', () => {
  it('release-please manifest matches the extension version', () => {
    const manifest = readJson('.release-please-manifest.json');
    const ext = readJson('packages/vscode/package.json');
    expect(manifest['.']).toBe(ext.version);
  });

  it('release-please config releases one version for the repo and bumps the extension', () => {
    const cfg = readJson('release-please-config.json');
    expect(cfg.packages['.']['release-type']).toBe('node');
    expect(cfg['bootstrap-sha']).toMatch(/^[0-9a-f]{40}$/);
    expect(JSON.stringify(cfg.packages['.']['extra-files'])).toContain('packages/vscode/package.json');
  });

  it('release-please bumps the core and extension version constants too (x-release-please-version, P2.18 D5)', () => {
    const cfg = readJson('release-please-config.json');
    const manifest = readJson('.release-please-manifest.json');
    const extra = cfg.packages['.']['extra-files'] as Array<{ type: string; path: string }>;
    for (const file of ['packages/core/src/index.ts', 'packages/vscode/src/core-manager.ts']) {
      expect(extra).toContainEqual({ type: 'generic', path: file });
      const line = readFileSync(path.join(rootDir, file), 'utf8')
        .split(/\r?\n/)
        .find((l) => l.includes('x-release-please-version'));
      expect(line, file).toBeDefined();
      expect(line).toContain(`'${manifest['.']}'`);
    }
  });

  it('release-please bumps intellij/gradle.properties (P3.7)', () => {
    const cfg = readJson('release-please-config.json');
    const manifest = readJson('.release-please-manifest.json');
    const extra = cfg.packages['.']['extra-files'] as Array<{ type: string; path: string }>;
    expect(extra).toContainEqual({ type: 'generic', path: 'intellij/gradle.properties' });
    // A trailing `# comment` would be part of a .properties value, so the version sits between block markers.
    const lines = readFileSync(path.join(rootDir, 'intellij/gradle.properties'), 'utf8').split(/\r?\n/);
    const start = lines.indexOf('# x-release-please-start-version');
    const end = lines.indexOf('# x-release-please-end');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(lines.slice(start + 1, end)).toEqual([`pluginVersion=${manifest['.']}`]);
  });

  it('every workspace package.json says MIT, e2e included (P2.19 M5)', () => {
    for (const rel of [
      'package.json',
      'e2e/package.json',
      'packages/core/package.json',
      'packages/mock-agent/package.json',
      'packages/protocol/package.json',
      'packages/vscode/package.json',
      'packages/web-ui/package.json',
    ]) {
      expect(readJson(rel).license, rel).toBe('MIT');
    }
  });

  it('conventions require Conventional Commits with the task code as scope and no unasked push', () => {
    const doc = readFileSync(path.join(rootDir, 'docs/conventions.md'), 'utf8');
    expect(doc).toMatch(/Conventional Commits/);
    expect(doc).toMatch(/feat\(P\d/);
    expect(doc).not.toMatch(/Never push, never create remotes/);
    expect(doc).toMatch(/push[^\n]*only when the user/i);
  });
});
