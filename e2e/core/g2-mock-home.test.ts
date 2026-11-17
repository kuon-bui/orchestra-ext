import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import { G2_MOCK_SCENARIO_DIR, writeMockHome } from '../../scripts/g2/mock-home.mjs';
import { SCENARIOS_ROOT } from '../helpers/core-harness.ts';

describe('writeMockHome (run-g2.mjs --mock)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'g2-mock-home-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('declares only claude and 9router, both as the mock agent on the g2-ide scenario', () => {
    const { home } = writeMockHome(tmpDir);
    expect(home).toBe(tmpDir);

    const cfg = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
    expect(Object.keys(cfg.agents).sort()).toEqual(['9router', 'claude']);
    expect(G2_MOCK_SCENARIO_DIR).toBe(path.join(SCENARIOS_ROOT, 'g2-ide'));

    for (const id of ['claude', '9router']) {
      const agent = cfg.agents[id];
      expect(agent.transport).toBe('acp');
      expect(agent.command).toBe(process.execPath);
      expect(agent.args).toEqual([MOCK_AGENT_MAIN]);
      expect(agent.env).toEqual({ ORCHESTRA_MOCK_SCENARIO_DIR: G2_MOCK_SCENARIO_DIR });
    }
    expect(cfg.agents.claude.roles).toContain('planner');
    expect(cfg.agents['9router'].roles).toEqual(expect.arrayContaining(['implementer', 'reviewer']));
  });

  it('is a valid home layer for the core config loader', () => {
    const { home } = writeMockHome(tmpDir);
    const loaded = loadConfig(undefined, { homeDir: home });
    expect(loaded.errors).toEqual([]);
    expect(loaded.sources).toContain(path.join(home, 'config.json'));
    expect(loaded.config.agents?.claude?.command).toBe(process.execPath);
    expect(loaded.config.agents?.['9router']?.command).toBe(process.execPath);
  });

  it('points at a scenario where 9router asks for npm test and S1 goes through review then fix', () => {
    for (const file of ['plan', 'implement-S1', 'implement-S2', 'review-S1-r0', 'fix-S1', 'review-S1-r1', 'review-S2']) {
      expect(existsSync(path.join(G2_MOCK_SCENARIO_DIR, `${file}.json`)), file).toBe(true);
    }
    const read = (name: string) => JSON.parse(readFileSync(path.join(G2_MOCK_SCENARIO_DIR, `${name}.json`), 'utf8'));
    const plan = read('plan').prompts[0][0].result;
    expect(plan.subtasks.map((s: { key: string; preferredAgent: string; dependsOn: string[] }) => [s.key, s.preferredAgent, s.dependsOn])).toEqual([
      ['S1', 'claude', []],
      ['S2', '9router', []],
    ]);
    expect(read('implement-S2').prompts[0]).toContainEqual(
      expect.objectContaining({ permission: expect.objectContaining({ tool: 'npm test' }) }),
    );
    expect(read('review-S1-r0').prompts[0][0].result.verdict).toBe('request_changes');
    expect(read('review-S1-r1').prompts[0][0].result.verdict).toBe('approve');
  });
});
