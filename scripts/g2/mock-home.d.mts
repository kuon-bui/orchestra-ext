export const MOCK_AGENT_MAIN: string;
export const G2_SCENARIOS: Record<
  string,
  { statefulAgents: string[]; dir?: string; limits?: { taskBudgetUsd?: number } }
>;
export const G2_DEFAULT_SCENARIO: string;
export const G2_MOCK_SCENARIO_DIR: string;
export function g2ScenarioDir(scenario?: string): string;
export function g2MockAgents(scenario: string, stateDir: string): Record<string, Record<string, unknown>>;
export function writeMockHome(dir: string, options?: { scenario?: string }): { home: string };
export const G3_MOCK_SCENARIO_DIR: string;
export function writeG3MockHome(dir: string): { home: string };
export const G4_MOCK_SCENARIO_DIR: string;
export function g4MockAgents(): Record<string, Record<string, unknown>>;
export function writeG4MockHome(dir: string): { home: string };
