import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import { G4_MOCK_SCENARIO_DIR, writeG4MockHome } from '../../scripts/g2/mock-home.mjs';
import { SCENARIOS_ROOT } from '../helpers/core-harness.ts';

const read = (name: string) => JSON.parse(readFileSync(path.join(G4_MOCK_SCENARIO_DIR, `${name}.json`), 'utf8'));

describe('writeG4MockHome (run-g4.mjs --mock)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'g4-mock-home-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('declares claude and 9router as the mock agent on the g4 scenario, and agy as not installed', () => {
    const { home } = writeG4MockHome(tmpDir);
    expect(home).toBe(tmpDir);
    expect(G4_MOCK_SCENARIO_DIR).toBe(path.join(SCENARIOS_ROOT, 'g4'));

    const cfg = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
    expect(Object.keys(cfg.agents).sort()).toEqual(['9router', 'agy', 'claude']);
    for (const id of ['claude', '9router']) {
      expect(cfg.agents[id]).toMatchObject({
        transport: 'acp',
        command: process.execPath,
        args: [MOCK_AGENT_MAIN],
        env: { ORCHESTRA_MOCK_SCENARIO_DIR: G4_MOCK_SCENARIO_DIR },
      });
    }
    // The built-in agy is the user's real Antigravity CLI: a mock run must never launch it.
    expect(cfg.agents.agy.command).toBe(path.join(home, 'agy-not-installed'));
    expect(existsSync(cfg.agents.agy.command)).toBe(false);
    const loaded = loadConfig(undefined, { homeDir: home });
    expect(loaded.errors).toEqual([]);
    expect(loaded.config.agents?.agy?.command).toBe(path.join(home, 'agy-not-installed'));
  });

  it('plans S1 on claude and S2 on 9router; every run leaves a last activity; S2 sleeps after its tool call', () => {
    const plan = read('plan').prompts[0].find((s: { result?: unknown }) => s.result).result;
    expect(plan.subtasks.map((s: { key: string; preferredAgent: string; dependsOn: string[] }) => [s.key, s.preferredAgent, s.dependsOn])).toEqual([
      ['S1', 'claude', []],
      ['S2', '9router', []],
    ]);
    expect(read('implement-S1').prompts[0][0]).toMatchObject({ tool: { title: expect.any(String) } });
    const s2 = read('implement-S2').prompts[0];
    expect(s2[0]).toMatchObject({ tool: { title: expect.any(String) } });
    expect(s2[1].sleep).toBeGreaterThanOrEqual(10_000);
    expect(read('review').prompts[0][0]).toMatchObject({ say: expect.any(String) });
    expect(read('review').prompts[0].at(-1).result.verdict).toBe('approve');
  });
});
