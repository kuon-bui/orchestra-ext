import { RequestError, agent, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { AgentApp } from '@agentclientprotocol/sdk';
import { MOCK_AGENT_NAME } from './meta.ts';
import { log } from './log.ts';
import { loadScenario, stepsForPrompt } from './scenario.ts';
import type { Scenario } from './scenario.ts';
import { resolveScenarioFile } from './scenario-select.ts';
import { createPromptCounter } from './prompt-counter.ts';
import { runSteps } from './steps.ts';

export const AUTH_METHOD_ID = 'mock-login';

export type MockAgentOptions = {
  /** File that holds the prompt index shared across processes (env ORCHESTRA_MOCK_STATE_FILE). */
  stateFile?: string;
  /**
   * When set, each session loads its scenario from this directory using ORCHESTRA_TASK.md
   * front-matter in the session cwd (see resolveScenarioFile). Overrides the fixed `scenario`.
   */
  scenarioDir?: string;
};

export function createMockAgent(scenario: Scenario | null, options: MockAgentOptions = {}): AgentApp {
  if (!scenario && !options.scenarioDir) {
    throw new Error('createMockAgent requires a scenario or scenarioDir');
  }
  const sessions = new Map<string, { cwd: string; scenario: Scenario }>();
  const running = new Map<string, AbortController>();
  let authenticated = false;
  const nextPromptIndex = createPromptCounter(options.stateFile);
  let sessionCount = 0;
  // Auth flags come from a fixed scenario when provided; dir mode uses per-session files (no auth).
  const authScenario = scenario;

  return agent({ name: MOCK_AGENT_NAME })
    .onRequest(methods.agent.initialize, ({ params }) => {
      log({ dir: 'in', method: methods.agent.initialize, params });
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: MOCK_AGENT_NAME, version: '0.0.0' },
        agentCapabilities: { loadSession: false },
        authMethods: authScenario?.requireAuth ? [{ id: AUTH_METHOD_ID, name: 'Mock login' }] : [],
      };
    })
    .onRequest(methods.agent.authenticate, ({ params }) => {
      log({ dir: 'in', method: methods.agent.authenticate, params });
      if (authScenario?.authFails) throw RequestError.authRequired(undefined, 'mock authentication failed');
      authenticated = true;
      return {};
    })
    .onRequest(methods.agent.session.new, ({ params }) => {
      log({ dir: 'in', method: methods.agent.session.new, params });
      if (authScenario?.requireAuth && !authenticated) {
        throw RequestError.authRequired(undefined, 'authentication required');
      }
      let sessionScenario: Scenario;
      try {
        if (options.scenarioDir) {
          sessionScenario = loadScenario(resolveScenarioFile(options.scenarioDir, params.cwd));
        } else if (scenario) {
          sessionScenario = scenario;
        } else {
          throw RequestError.invalidParams(undefined, 'no scenario configured');
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw RequestError.invalidParams(undefined, msg);
      }
      const sessionId = `mock-session-${++sessionCount}`;
      sessions.set(sessionId, { cwd: params.cwd, scenario: sessionScenario });
      return { sessionId };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      log({ dir: 'in', method: methods.agent.session.prompt, params });
      const session = sessions.get(params.sessionId);
      if (!session) throw RequestError.invalidParams(undefined, `unknown session ${params.sessionId}`);
      const steps = stepsForPrompt(session.scenario, nextPromptIndex());
      const abort = new AbortController();
      running.set(params.sessionId, abort);
      try {
        const stopReason = await runSteps(steps, {
          sessionId: params.sessionId,
          cwd: session.cwd,
          client,
          signal: abort.signal,
        });
        return { stopReason };
      } finally {
        running.delete(params.sessionId);
      }
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      log({ dir: 'in', method: methods.agent.session.cancel, params });
      const session = sessions.get(params.sessionId);
      if (!session?.scenario.ignoreCancel) running.get(params.sessionId)?.abort();
    })
    .onNotification('*', ({ method, params }) => {
      log({ dir: 'in', method, params });
    })
    .onRequest('*', ({ method, params }) => {
      log({ dir: 'in', method, params });
      throw RequestError.methodNotFound(method);
    });
}
