import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_MAIN } from '../../packages/mock-agent/src/index.ts';

export { MOCK_AGENT_MAIN };

const root = fileURLToPath(new URL('../../', import.meta.url));

/** Scenario folder shared by both mock agents (kind[-subtaskKey][-rN].json files, see mock-agent). */
export const G2_MOCK_SCENARIO_DIR = path.join(root, 'e2e', 'fixtures', 'scenarios', 'g2-ide');

/** Same shape as `mockAgent()` in e2e/helpers/core-harness.ts, without pulling @orchestra/core into a script. */
function mockAgent(scenarioDir, roles) {
  return {
    transport: 'acp',
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: { ORCHESTRA_MOCK_SCENARIO_DIR: scenarioDir },
    roles,
    maxConcurrent: 2,
  };
}

/**
 * Writes a throwaway ORCHESTRA_HOME for `run-g2.mjs --mock`: its config.json declares the agents `claude` and
 * `9router` as the mock agent (the SEA core does not bundle @orchestra/mock-agent, so they are external
 * `node <main.ts>` commands). Nothing else goes in it: roles, verify and the narrowed allowlist come from the
 * sample repo config, exactly as in a real G2 run.
 *
 * @param {string} dir
 * @returns {{ home: string }}
 */
export function writeMockHome(dir) {
  mkdirSync(dir, { recursive: true });
  const config = {
    version: 1,
    agents: {
      claude: mockAgent(G2_MOCK_SCENARIO_DIR, ['planner', 'implementer', 'reviewer']),
      '9router': mockAgent(G2_MOCK_SCENARIO_DIR, ['implementer', 'reviewer']),
    },
  };
  writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { home: dir };
}
