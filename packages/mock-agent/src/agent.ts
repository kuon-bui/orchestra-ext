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

type MockSessionState = {
  cwd: string;
  scenario: Scenario;
  currentModel?: string;
  currentMode?: string;
};

function buildConfigOptions(session: MockSessionState): unknown[] {
  const options: unknown[] = [];
  if (session.scenario.modes && session.scenario.modes.length > 0) {
    const modeValue = session.currentMode ?? session.scenario.modes[0]!;
    options.push({
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: modeValue,
      options: session.scenario.modes.map((m) => ({ value: m, name: m })),
    });
  }
  if ((session.scenario.models && session.scenario.models.length > 0) || session.currentModel !== undefined) {
    const currentModel = session.currentModel ?? session.scenario.models![0]!;
    const selectOptions = (session.scenario.models ?? [currentModel]).map((m) => ({
      value: m,
      name: m,
    }));
    const optionsField = session.scenario.groupModels
      ? [{ group: 'models', name: 'Models', options: selectOptions }]
      : selectOptions;
    options.push({
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: currentModel,
      options: optionsField,
    });
  }
  return options;
}

export function createMockAgent(scenario: Scenario | null, options: MockAgentOptions = {}): AgentApp {
  if (!scenario && !options.scenarioDir) {
    throw new Error('createMockAgent requires a scenario or scenarioDir');
  }
  const sessions = new Map<string, MockSessionState>();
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
      const sessionState: MockSessionState = {
        cwd: params.cwd,
        scenario: sessionScenario,
        currentModel: sessionScenario.models?.[0],
        currentMode: sessionScenario.defaultMode ?? sessionScenario.modes?.[0],
      };
      sessions.set(sessionId, sessionState);
      const configOptions = buildConfigOptions(sessionState);
      return {
        sessionId,
        ...(configOptions.length > 0 ? { configOptions: configOptions as never } : {}),
      };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params, client }) => {
      log({ dir: 'in', method: methods.agent.session.setConfigOption, params });
      const session = sessions.get(params.sessionId);
      if (!session) throw RequestError.invalidParams(undefined, `unknown session ${params.sessionId}`);
      const { configId, value } = params;
      const valueStr = String(value);

      if (configId === 'mode') {
        if (!session.scenario.modes || session.scenario.modes.length === 0) {
          throw RequestError.invalidParams(undefined, `unknown config option ${configId}`);
        }
        if (session.scenario.failModes?.includes(valueStr)) {
          throw new RequestError(-32603, `mode ${valueStr} failed`, {
            details: `mode ${valueStr} failed`,
          });
        }
        let chosenMode = valueStr;
        if (session.scenario.fuzzyModes && valueStr in session.scenario.fuzzyModes) {
          chosenMode = session.scenario.fuzzyModes[valueStr]!;
        }
        session.currentMode = chosenMode;
      } else if (configId === 'model') {
        if (session.scenario.failModels?.includes(valueStr)) {
          throw new RequestError(-32603, `model ${valueStr} failed to initialize`, {
            details: `model ${valueStr} failed to initialize`,
          });
        }
        let chosenValue = valueStr;
        if (session.scenario.fuzzyModels && valueStr in session.scenario.fuzzyModels) {
          chosenValue = session.scenario.fuzzyModels[valueStr]!;
        }
        session.currentModel = chosenValue;
      } else {
        throw RequestError.invalidParams(undefined, `unknown config option ${configId}`);
      }

      const configOptions = buildConfigOptions(session);

      // A successful set first sends config_option_update with the full options, then answers.
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        } as never,
      });

      return { configOptions: configOptions as never };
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
