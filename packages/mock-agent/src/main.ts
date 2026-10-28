import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createMockAgent } from './agent.ts';
import { log } from './log.ts';
import { ScenarioError, loadScenario } from './scenario.ts';
import type { Scenario } from './scenario.ts';

const file = process.env.ORCHESTRA_MOCK_SCENARIO;
const scenarioDir = process.env.ORCHESTRA_MOCK_SCENARIO_DIR;

if (!file && !scenarioDir) {
  log({ dir: 'fatal', error: 'ORCHESTRA_MOCK_SCENARIO or ORCHESTRA_MOCK_SCENARIO_DIR is required' });
  process.exit(2);
}

let scenario: Scenario | null = null;
if (file) {
  try {
    scenario = loadScenario(file);
  } catch (e) {
    if (!(e instanceof ScenarioError)) throw e;
    log({ dir: 'fatal', error: e.message });
    process.exit(2);
  }
}

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);
const connection = createMockAgent(scenario, {
  stateFile: process.env.ORCHESTRA_MOCK_STATE_FILE || undefined,
  scenarioDir: scenarioDir || undefined,
}).connect(stream);
// A pending sleep or hang must not keep the process alive once core closes stdin.
void connection.closed.then(() => process.exit(0));
