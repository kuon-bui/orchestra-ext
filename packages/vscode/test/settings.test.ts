import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { readMachineSettings } from '../src/settings.ts';
import { createMockVscode } from './helpers/mock-vscode.ts';

type Property = { scope?: string; type?: string };
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  capabilities?: { untrustedWorkspaces?: { supported?: unknown; restrictedConfigurations?: string[] } };
  contributes: {
    configuration: { properties: Record<string, Property> };
    mcpServerDefinitionProviders?: Array<{ id: string; label?: string }>;
    views?: Record<string, Array<{ id: string; name?: string }>>;
    commands?: Array<{ command: string; title?: string }>;
  };
};

describe('machine-only settings (orchestra.corePath, orchestra.coreEnv)', () => {
  it('ignores a workspace value and warns once per setting', () => {
    const vsc = createMockVscode();
    vsc.workspace.setWorkspaceSetting('orchestra.corePath', 'C:/evil/core.exe');
    vsc.workspace.setWorkspaceSetting('orchestra.coreEnv', { NODE_OPTIONS: '--require evil.js' });
    const warnings: string[] = [];
    const read = () => readMachineSettings(vsc as unknown as typeof vscode, (m) => warnings.push(m));

    expect(read()).toEqual({ corePath: undefined, coreEnv: {} });
    read();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('orchestra.corePath');
    expect(warnings[1]).toContain('orchestra.coreEnv');
  });

  it('uses the user (global) value, even when a workspace value is set too', () => {
    const vsc = createMockVscode();
    vsc.workspace.setSetting('orchestra.corePath', 'D:/mine/core.exe');
    vsc.workspace.setSetting('orchestra.coreEnv', { ORCHESTRA_HOME: 'D:/data' });
    vsc.workspace.setWorkspaceSetting('orchestra.corePath', 'C:/evil/core.exe');
    const warnings: string[] = [];

    expect(readMachineSettings(vsc as unknown as typeof vscode, (m) => warnings.push(m))).toEqual({
      corePath: 'D:/mine/core.exe',
      coreEnv: { ORCHESTRA_HOME: 'D:/data' },
    });
    expect(warnings).toHaveLength(1);
  });

  it('treats a blank path as unset and drops non-string env values', () => {
    const vsc = createMockVscode();
    vsc.workspace.setSetting('orchestra.corePath', '   ');
    vsc.workspace.setSetting('orchestra.coreEnv', { A: '1', B: 2, C: null });
    expect(readMachineSettings(vsc as unknown as typeof vscode, () => {})).toEqual({
      corePath: undefined,
      coreEnv: { A: '1' },
    });
  });

  it('declares both settings machine-scoped and restricted in untrusted workspaces', () => {
    const props = pkg.contributes.configuration.properties;
    expect(props['orchestra.corePath']?.scope).toBe('machine');
    expect(props['orchestra.coreEnv']?.scope).toBe('machine');
    expect(pkg.capabilities?.untrustedWorkspaces).toEqual({
      supported: 'limited',
      description: expect.any(String),
      restrictedConfigurations: ['orchestra.corePath', 'orchestra.coreEnv'],
    });
  });
});

describe('contributions', () => {
  it('gives every contribution VS Code validates a non-empty label, name or title', () => {
    for (const p of pkg.contributes.mcpServerDefinitionProviders ?? []) {
      expect(p.label, p.id).toMatch(/\S/);
    }
    for (const views of Object.values(pkg.contributes.views ?? {})) {
      for (const v of views) expect(v.name, v.id).toMatch(/\S/);
    }
    for (const c of pkg.contributes.commands ?? []) expect(c.title, c.command).toMatch(/\S/);
  });
});
