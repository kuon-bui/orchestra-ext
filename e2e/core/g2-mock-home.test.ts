import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import { G2_MOCK_SCENARIO_DIR, G2_SCENARIOS, g2ScenarioDir, writeMockHome } from '../../scripts/g2/mock-home.mjs';
import { SCENARIOS_ROOT } from '../helpers/core-harness.ts';

describe('writeMockHome (run-g2.mjs --mock)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'g2-mock-home-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('declares claude and 9router as the mock agent on the g2-ide scenario, and agy as not installed', () => {
    const { home } = writeMockHome(tmpDir);
    expect(home).toBe(tmpDir);

    const cfg = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
    expect(Object.keys(cfg.agents).sort()).toEqual(['9router', 'agy', 'claude']);
    // The built-in agy is the user's real Antigravity CLI (P3.2): a mock run must never launch it.
    expect(cfg.agents.agy.command).toBe(path.join(home, 'agy-not-installed'));
    expect(existsSync(cfg.agents.agy.command)).toBe(false);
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

  it('uses the default scenario without state files, and a named scenario with its stateful agents', () => {
    const def = JSON.parse(readFileSync(path.join(writeMockHome(tmpDir).home, 'config.json'), 'utf8'));
    expect(def.agents.claude.env.ORCHESTRA_MOCK_STATE_FILE).toBeUndefined();

    const retryHome = path.join(tmpDir, 'retry');
    writeMockHome(retryHome, { scenario: 'g2-ide-retry' });
    const cfg = JSON.parse(readFileSync(path.join(retryHome, 'config.json'), 'utf8'));
    expect(cfg.agents.claude.env).toEqual({
      ORCHESTRA_MOCK_SCENARIO_DIR: g2ScenarioDir('g2-ide-retry'),
      ORCHESTRA_MOCK_STATE_FILE: path.join(retryHome, 'mock-state-claude'),
    });
    expect(cfg.agents['9router'].env).toEqual({ ORCHESTRA_MOCK_SCENARIO_DIR: g2ScenarioDir('g2-ide-retry') });
    expect(() => writeMockHome(path.join(tmpDir, 'x'), { scenario: 'nope' })).toThrow(/unknown G2 mock scenario/);
  });

  it('has a folder for every named scenario, and the retry ones only differ from g2-ide in implement-S1', () => {
    const base = readdirSync(G2_MOCK_SCENARIO_DIR).sort();
    for (const name of Object.keys(G2_SCENARIOS)) {
      const dir = g2ScenarioDir(name);
      expect(readdirSync(dir).sort(), name).toEqual(base);
      for (const file of base.filter((f) => f !== 'implement-S1.json')) {
        expect(readFileSync(path.join(dir, file), 'utf8'), `${name}/${file}`).toBe(
          readFileSync(path.join(G2_MOCK_SCENARIO_DIR, file), 'utf8'),
        );
      }
    }
    const retryS1 = JSON.parse(readFileSync(path.join(g2ScenarioDir('g2-ide-retry'), 'implement-S1.json'), 'utf8'));
    // claude's index: plan 0, two invalid S1 reports 1-2, the retried run 3+ (last list) is valid.
    expect(retryS1.prompts).toHaveLength(4);
    expect(retryS1.prompts[3].at(-1).result.status).toBe('done');
    expect(retryS1.prompts[2].at(-1).result.status).toBe('finished');
  });

  it('sets a tiny task budget only for g2-ide-budget, which reuses the g2-ide agents', () => {
    const def = JSON.parse(readFileSync(path.join(writeMockHome(tmpDir).home, 'config.json'), 'utf8'));
    expect(def.limits).toBeUndefined();

    const budgetHome = path.join(tmpDir, 'budget');
    writeMockHome(budgetHome, { scenario: 'g2-ide-budget' });
    const cfg = JSON.parse(readFileSync(path.join(budgetHome, 'config.json'), 'utf8'));
    expect(cfg.limits).toEqual({ taskBudgetUsd: 0.015 });
    expect(g2ScenarioDir('g2-ide-budget')).toBe(G2_MOCK_SCENARIO_DIR);
    expect(cfg.agents.claude.env).toEqual({ ORCHESTRA_MOCK_SCENARIO_DIR: G2_MOCK_SCENARIO_DIR });

    const loaded = loadConfig(undefined, { homeDir: budgetHome });
    expect(loaded.errors).toEqual([]);
    expect(loaded.config.limits?.taskBudgetUsd).toBe(0.015);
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
