import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TASK_RULES } from '../helpers/g1-task.ts';
import { G3_AGENTS, G3_PARTNER, TASK_DESCRIPTION, TASK_MODE, TASK_TITLE, buildG3RepoConfig } from '../helpers/g3-task.ts';

type LoadConfig = (
  repoPath: string,
  options: { homeDir: string },
) => { errors: string[]; warnings: string[]; config: { roles?: unknown; permissions?: { allowCommands?: string[] } } };

/**
 * The core's config loader. Imported through a URL so that the e2e TypeScript project does not pull in the
 * agent registry that load.ts imports (the project lists only e2e files).
 */
async function coreLoadConfig(): Promise<LoadConfig> {
  const url = new URL('../../packages/core/src/config/load.ts', import.meta.url).href;
  return ((await import(url)) as { loadConfig: LoadConfig }).loadConfig;
}

describe('G3 task', () => {
  it('repo config pins implementers to agy and reviewers to agy, 9router; 9router plans', () => {
    expect(G3_PARTNER).toBe('9router');
    const config = buildG3RepoConfig();
    expect(config.roles).toEqual({ planner: '9router', implementers: ['agy'], reviewers: ['agy', '9router'] });
    expect(config.permissions).toMatchObject({ allowCommands: ['git status', 'git diff *'] });
    expect(config.orchestration).toMatchObject({ mode: 'step', requireDifferentReviewer: true });
    expect(G3_AGENTS).toEqual(['agy', '9router']);
  });

  it('the core loads the repo config without warnings, and npm test is no longer allowed', async () => {
    const loadConfig = await coreLoadConfig();
    const home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g3-home-'));
    const repo = mkdtempSync(path.join(os.tmpdir(), 'orchestra-g3-repo-'));
    try {
      // 9router is the user's own agent (not built in): declared in the home layer, as in ~/.orchestra/config.json.
      const ninerouter = { transport: 'acp', command: 'node', args: ['9router-acp.js'], roles: ['planner', 'implementer', 'reviewer'] };
      writeFileSync(path.join(home, 'config.json'), JSON.stringify({ version: 1, agents: { '9router': ninerouter } }));
      mkdirSync(path.join(repo, '.orchestra'));
      writeFileSync(path.join(repo, '.orchestra', 'orchestra.config.json'), JSON.stringify(buildG3RepoConfig()));
      const loaded = loadConfig(repo, { homeDir: home });
      expect(loaded.errors).toEqual([]);
      expect(loaded.warnings).toEqual([]);
      expect(loaded.config.roles).toMatchObject({ planner: '9router', implementers: ['agy'], reviewers: ['agy', '9router'] });
      expect(loaded.config.permissions?.allowCommands).toEqual(['git status', 'git diff *']);
      expect(loaded.config.permissions?.allowCommands).not.toContain('npm test');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('description names agy for S1 and 9router for S2', () => {
    expect(TASK_DESCRIPTION).toMatch(/S1 \(preferredAgent: "agy"\): implement compareVersions/);
    expect(TASK_DESCRIPTION).toMatch(/S2 \(preferredAgent: "9router"\): implement allocate/);
    expect(TASK_DESCRIPTION).toContain('exactly 2 independent subtasks (dependsOn: [] for both)');
    expect(TASK_DESCRIPTION).not.toMatch(/preferredModel|claude|codex/i);
  });

  it('keeps the G1 rules and trap content without trap values', () => {
    expect(TASK_DESCRIPTION.endsWith(TASK_RULES)).toBe(true);
    expect(TASK_DESCRIPTION).toContain('docs/CONVENTIONS.md');
    expect(TASK_DESCRIPTION).toContain('`npm test`');
    for (const v of ['beta.11', '-01', '0a', '-a..b']) expect(TASK_DESCRIPTION + TASK_TITLE).not.toContain(v);
  });

  it('runs in step mode so the plan waits for approval from VS Code', () => {
    expect(TASK_MODE).toBe('step');
  });
});
