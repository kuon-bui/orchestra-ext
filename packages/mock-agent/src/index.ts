import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_NAME } from './meta.ts';

export { MOCK_AGENT_NAME };
export { PROTOCOL_VERSION } from '@orchestra/protocol';
export type { Scenario, Step } from './scenario.ts';
export { readTaskFrontMatter, resolveScenarioFile } from './scenario-select.ts';
export type { TaskFrontMatter } from './scenario-select.ts';

// Spawn as: spawn(process.execPath, [MOCK_AGENT_MAIN], { env: { ORCHESTRA_MOCK_SCENARIO: scenarioPath('plan-ok') } }).
// Or dir mode: env ORCHESTRA_MOCK_SCENARIO_DIR pointing at a folder of kind[-subtaskKey][-rN].json files.
export const MOCK_AGENT_MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

export function scenarioPath(name: string): string {
  return fileURLToPath(new URL(`../scenarios/${name}.json`, import.meta.url));
}

export function scenariosRoot(): string {
  return fileURLToPath(new URL('../scenarios/', import.meta.url));
}
