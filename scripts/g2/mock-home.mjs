import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_MAIN } from '../../packages/mock-agent/src/index.ts';

export { MOCK_AGENT_MAIN };

const root = fileURLToPath(new URL('../../', import.meta.url));
const SCENARIOS_ROOT = path.join(root, 'e2e', 'fixtures', 'scenarios');

/**
 * Mock scenarios for `run-g2.mjs --mock --scenario <name>` (folders of kind[-subtaskKey][-rN].json files under
 * e2e/fixtures/scenarios, shared by both mock agents). `statefulAgents` get ORCHESTRA_MOCK_STATE_FILE, so the
 * index into a file's `prompts` advances across the agent's runs.
 * - g2-ide: S1 (claude) and S2 (9router) in parallel, 9router asks for `npm test`, S1 review → fix → approve.
 * - g2-ide-retry: the same, but claude's first S1 implement attempts return an invalid report, so S1 ends
 *   `failed`; the next one (after the user's Retry) succeeds. claude's prompt index: plan 0, S1 attempts 1-2,
 *   anything from 3 on is the good list.
 * - g2-ide-fail-twice: S1 never produces a valid report, so it fails again after the one Retry: checks the
 *   driver's failure path (stop, keep the IDE and core running). Not a passing G2 run.
 * - g2-ide-budget: the g2-ide agents (`dir`), with a $0.015 task budget in the mock home's `limits`. The mock
 *   reports $0.01 per implement/fix run, so the second cost report pauses the task (`budget_exceeded: usd`, $0.02 of
 *   $0.015); the driver resumes it once from the board with the pre-filled $1.015 and the task completes.
 */
export const G2_SCENARIOS = {
  'g2-ide': { statefulAgents: [] },
  'g2-ide-retry': { statefulAgents: ['claude'] },
  'g2-ide-fail-twice': { statefulAgents: [] },
  'g2-ide-budget': { statefulAgents: [], dir: 'g2-ide', limits: { taskBudgetUsd: 0.015 } },
};
export const G2_DEFAULT_SCENARIO = 'g2-ide';

/** Scenario folder for a G2 mock scenario name. */
export function g2ScenarioDir(scenario = G2_DEFAULT_SCENARIO) {
  if (!Object.hasOwn(G2_SCENARIOS, scenario)) {
    throw new Error(`unknown G2 mock scenario "${scenario}" (known: ${Object.keys(G2_SCENARIOS).join(', ')})`);
  }
  return path.join(SCENARIOS_ROOT, G2_SCENARIOS[scenario].dir ?? scenario);
}

/** Scenario folder of the default G2 mock run. */
export const G2_MOCK_SCENARIO_DIR = g2ScenarioDir(G2_DEFAULT_SCENARIO);

/** Same shape as `mockAgent()` in e2e/helpers/core-harness.ts, without pulling @orchestra/core into a script. */
function mockAgent(scenarioDir, roles, stateFile) {
  return {
    transport: 'acp',
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: {
      ORCHESTRA_MOCK_SCENARIO_DIR: scenarioDir,
      ...(stateFile ? { ORCHESTRA_MOCK_STATE_FILE: stateFile } : {}),
    },
    roles,
    maxConcurrent: 2,
  };
}

/**
 * The `claude` and `9router` agent entries of a G2 mock scenario; state files (if any) go in `stateDir`.
 *
 * @param {string} scenario
 * @param {string} stateDir
 */
export function g2MockAgents(scenario, stateDir) {
  const dir = g2ScenarioDir(scenario);
  const { statefulAgents } = G2_SCENARIOS[scenario];
  const state = (id) => (statefulAgents.includes(id) ? path.join(stateDir, `mock-state-${id}`) : undefined);
  return claudeAnd9router(dir, state);
}

/** The mock `claude` (planner, implementer, reviewer) and `9router` (implementer, reviewer) on one scenario folder. */
function claudeAnd9router(dir, state = () => undefined) {
  return {
    claude: mockAgent(dir, ['planner', 'implementer', 'reviewer'], state('claude')),
    '9router': mockAgent(dir, ['implementer', 'reviewer'], state('9router')),
  };
}

/**
 * The built-in agy is the user's real Antigravity CLI (P3.2): its health probe would launch it, so a mock home points
 * it at a file in `dir` that does not exist and it shows as not installed.
 */
function absentAgy(dir) {
  return {
    transport: 'acp',
    command: path.join(dir, 'agy-not-installed'),
    roles: ['implementer', 'reviewer'],
    maxConcurrent: 1,
  };
}

/**
 * Writes a throwaway ORCHESTRA_HOME for `run-g2.mjs --mock`: its config.json declares the agents `claude` and
 * `9router` as the mock agent (the SEA core does not bundle @orchestra/mock-agent, so they are external
 * `node <main.ts>` commands), and the built-in `agy` as not installed. Nothing else goes in it, except the `limits` of a scenario that sets them
 * (g2-ide-budget): roles, verify and the narrowed allowlist come from the sample repo config, exactly as in a real
 * G2 run.
 *
 * @param {string} dir
 * @param {{ scenario?: string }} [options]
 * @returns {{ home: string }}
 */
export function writeMockHome(dir, options = {}) {
  mkdirSync(dir, { recursive: true });
  const scenario = options.scenario ?? G2_DEFAULT_SCENARIO;
  const limits = G2_SCENARIOS[scenario]?.limits;
  const config = { version: 1, agents: { ...g2MockAgents(scenario, dir), agy: absentAgy(dir) }, ...(limits ? { limits } : {}) };
  writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { home: dir };
}

/**
 * Scenario folder of `run-g3.mjs --mock` (e2e/fixtures/scenarios/g3-ide, shared by both mock agents): the planner
 * (9router) puts S1 on agy and S2 on 9router; agy asks for `npm test` while implementing S1, which IntelliJ answers;
 * 9router reviews S1 and agy reviews S2, both approve. Every file offers the session modes `default` and `plan`,
 * because the mock `agy` keeps the built-in agy's `sessionModes` and the core switches to one of them.
 */
export const G3_MOCK_SCENARIO_DIR = path.join(SCENARIOS_ROOT, 'g3-ide');

/**
 * Writes a throwaway ORCHESTRA_HOME for `run-g3.mjs --mock`: its config.json declares exactly the two G3 agents,
 * `9router` (the partner of agy, G3_PARTNER in e2e/helpers/g3-task.ts) and `agy`, as the mock agent. `agy` replaces the built-in Antigravity CLI command, so a mock run never
 * launches the real one. Roles, verify and the narrowed allowlist come from the sample repo config (g3-task.ts).
 *
 * @param {string} dir
 * @returns {{ home: string }}
 */
export function writeG3MockHome(dir) {
  mkdirSync(dir, { recursive: true });
  const config = {
    version: 1,
    agents: {
      '9router': mockAgent(G3_MOCK_SCENARIO_DIR, ['planner', 'implementer', 'reviewer']),
      agy: mockAgent(G3_MOCK_SCENARIO_DIR, ['implementer', 'reviewer']),
    },
  };
  writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { home: dir };
}

/**
 * Scenario folder of `run-g4.mjs --mock` (e2e/fixtures/scenarios/g4, written by write-scenarios.mjs from the P4.4
 * `continue` case, shared by both mock agents): S1 on claude, S2 on 9router in parallel; S2 sleeps 15 s after its tool
 * call, the window in which the driver edits README.md in the main repo so that the task fails with
 * `main_repo_modified`; every review approves.
 */
export const G4_MOCK_SCENARIO_DIR = path.join(SCENARIOS_ROOT, 'g4');

/** The `claude` and `9router` agent entries of the G4 mock home. */
export function g4MockAgents() {
  return claudeAnd9router(G4_MOCK_SCENARIO_DIR);
}

/**
 * Writes a throwaway ORCHESTRA_HOME for `run-g4.mjs --mock`: `claude` and `9router` as the mock agent on the g4
 * scenario, and the built-in `agy` as not installed. Roles, verify and the parallelism come from the sample repo
 * config (run-g4.mjs), as in G2.
 *
 * @param {string} dir
 * @returns {{ home: string }}
 */
export function writeG4MockHome(dir) {
  mkdirSync(dir, { recursive: true });
  const config = { version: 1, agents: { ...g4MockAgents(), agy: absentAgy(dir) } };
  writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { home: dir };
}
