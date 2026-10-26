import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_NAME } from './meta.ts';

export { MOCK_AGENT_NAME };
export { PROTOCOL_VERSION } from '@orchestra/protocol';
export type { Scenario, Step } from './scenario.ts';

// Spawn as: spawn(process.execPath, [MOCK_AGENT_MAIN], { env: { ORCHESTRA_MOCK_SCENARIO: scenarioPath('plan-ok') } }).
export const MOCK_AGENT_MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

export function scenarioPath(name: string): string {
  return fileURLToPath(new URL(`../scenarios/${name}.json`, import.meta.url));
}
