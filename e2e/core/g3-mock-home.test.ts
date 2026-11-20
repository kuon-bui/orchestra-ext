import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import { G3_MOCK_SCENARIO_DIR, writeG3MockHome } from '../../scripts/g2/mock-home.mjs';
import { SCENARIOS_ROOT } from '../helpers/core-harness.ts';

const read = (name: string) => JSON.parse(readFileSync(path.join(G3_MOCK_SCENARIO_DIR, `${name}.json`), 'utf8'));

describe('writeG3MockHome (run-g3.mjs --mock)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'g3-mock-home-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('g3 mock home declares 9router and agy only', () => {
    const { home } = writeG3MockHome(tmpDir);
    expect(home).toBe(tmpDir);
    expect(G3_MOCK_SCENARIO_DIR).toBe(path.join(SCENARIOS_ROOT, 'g3-ide'));

    const cfg = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
    expect(Object.keys(cfg.agents).sort()).toEqual(['9router', 'agy']);
    expect(cfg.limits).toBeUndefined();
    for (const id of ['9router', 'agy']) {
      expect(cfg.agents[id]).toMatchObject({
        transport: 'acp',
        command: process.execPath,
        args: [MOCK_AGENT_MAIN],
        env: { ORCHESTRA_MOCK_SCENARIO_DIR: G3_MOCK_SCENARIO_DIR },
      });
    }
    expect(cfg.agents['9router'].roles).toEqual(['planner', 'implementer', 'reviewer']);
    expect(cfg.agents.agy.roles).toEqual(['implementer', 'reviewer']);

    // The core keeps every other agent it has built in (claude, codex...) but a mock run's repo config only names
    // 9router and agy, and agy is the mock: the user's real Antigravity CLI is never launched.
    const loaded = loadConfig(undefined, { homeDir: home });
    expect(loaded.errors).toEqual([]);
    expect(loaded.config.agents?.agy?.command).toBe(process.execPath);
    expect(loaded.config.agents?.agy?.args).toEqual([MOCK_AGENT_MAIN]);
  });

  it('every g3 scenario file offers the session modes the built-in agy maps to', () => {
    const loaded = loadConfig(undefined, { homeDir: writeG3MockHome(tmpDir).home });
    const modes = Object.values(loaded.config.agents?.agy?.sessionModes ?? {});
    expect(modes.length).toBeGreaterThan(0);
    for (const file of readdirSync(G3_MOCK_SCENARIO_DIR)) {
      const scenario = JSON.parse(readFileSync(path.join(G3_MOCK_SCENARIO_DIR, file), 'utf8'));
      expect(scenario.modes, file).toEqual(expect.arrayContaining(modes));
    }
  });

  it('plans S1 for agy and S2 for 9router, independent', () => {
    for (const file of ['plan', 'implement-S1', 'implement-S2', 'review-S1', 'review-S2']) {
      expect(existsSync(path.join(G3_MOCK_SCENARIO_DIR, `${file}.json`)), file).toBe(true);
    }
    const plan = read('plan').prompts[0][0].result;
    expect(plan.subtasks.map((s: { key: string; preferredAgent: string; dependsOn: string[] }) => [s.key, s.preferredAgent, s.dependsOn])).toEqual([
      ['S1', 'agy', []],
      ['S2', '9router', []],
    ]);
    expect(plan.verify).toEqual(['node --test']);
  });

  it('g3 scenario has an npm test permission in agy implement S1', () => {
    expect(read('implement-S1').prompts[0]).toContainEqual(
      expect.objectContaining({ permission: expect.objectContaining({ tool: 'npm test' }) }),
    );
    expect(read('review-S1').prompts[0][0].result.verdict).toBe('approve');
    expect(read('review-S2').prompts[0][0].result.verdict).toBe('approve');
  });
});
