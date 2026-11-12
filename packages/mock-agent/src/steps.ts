import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RequestError, methods } from '@agentclientprotocol/sdk';
import type { AgentContext, PermissionOption, SessionUpdate, StopReason } from '@agentclientprotocol/sdk';
import { DEFAULT_PERMISSION_OPTIONS } from './scenario.ts';
import type { Step } from './scenario.ts';
import { log } from './log.ts';

export type StepContext = {
  sessionId: string;
  cwd: string;
  client: AgentContext;
  // Aborts when the client sends session/cancel (never aborts when the scenario sets ignoreCancel).
  signal: AbortSignal;
};

// The v1 usage_update has no input/output split, so `used` is their sum against a fixed context size.
export const USAGE_CONTEXT_SIZE = 200_000;
export const RESULT_FILE = 'ORCHESTRA_RESULT.json';
export const TASK_FILE = 'ORCHESTRA_TASK.md';
const SUBTASK_KEY = /^subtaskKey:\s*(\S+)\s*$/m;
// Internal error, the code an agent uses for a provider failure it cannot classify.
const DEFAULT_ERROR_CODE = -32603;

/** Replaces `{{subtaskKey}}` with the key Orchestra wrote into the task file, so one scenario serves many subtasks. */
function expand(ctx: StepContext, text: string): string {
  if (!text.includes('{{subtaskKey}}')) return text;
  let key = '';
  try {
    key = SUBTASK_KEY.exec(readFileSync(path.join(ctx.cwd, TASK_FILE), 'utf8'))?.[1] ?? '';
  } catch {
    // No task file: the placeholder becomes empty.
  }
  return text.replaceAll('{{subtaskKey}}', key);
}

const CANCELLED = Symbol('cancelled');
let toolCallCounter = 0;

function raceAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T | typeof CANCELLED> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve(CANCELLED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(CANCELLED);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function update(ctx: StepContext, u: SessionUpdate): Promise<void> {
  return ctx.client.notify(methods.client.session.update, { sessionId: ctx.sessionId, update: u });
}

function say(ctx: StepContext, text: string, channel: 'answer' | 'thought' = 'answer'): Promise<void> {
  return update(ctx, {
    sessionUpdate: channel === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk',
    content: { type: 'text', text },
  });
}

// Returns a stop reason to end the turn early, or undefined to continue with the next step.
async function execute(step: Step, ctx: StepContext): Promise<StopReason | undefined> {
  if ('say' in step) {
    await say(ctx, expand(ctx, step.say), step.channel);
  } else if ('tool' in step) {
    const toolCallId = `mock-tool-${++toolCallCounter}`;
    await update(ctx, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: step.tool.title,
      kind: 'other',
      status: 'in_progress',
    });
    await update(ctx, { sessionUpdate: 'tool_call_update', toolCallId, status: step.tool.status });
  } else if ('writeFile' in step) {
    const { via } = step.writeFile;
    const content = expand(ctx, step.writeFile.content);
    const abs = path.resolve(ctx.cwd, expand(ctx, step.writeFile.path));
    if (via === 'acp') {
      try {
        await ctx.client.request(methods.client.fs.writeTextFile, {
          sessionId: ctx.sessionId,
          path: abs,
          content,
        });
      } catch (err) {
        if (step.writeFile.onDeny !== 'continue') throw err;
      }
    } else {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  } else if ('readFile' in step) {
    const abs = path.resolve(ctx.cwd, step.readFile.path);
    const res = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId: ctx.sessionId,
      path: abs,
    });
    log({ dir: 'step', step: 'readFile', path: abs, length: res.content.length });
  } else if ('terminal' in step) {
    const { command, args } = step.terminal;
    const terminal = await ctx.client.createTerminal({
      sessionId: ctx.sessionId,
      command,
      args,
      cwd: ctx.cwd,
    });
    try {
      const exit = await terminal.waitForExit();
      log({
        dir: 'step',
        step: 'terminal',
        command,
        exitCode: exit.exitCode ?? null,
        signal: exit.signal ?? null,
      });
    } finally {
      await terminal.release();
    }
  } else if ('permission' in step) {
    const options: PermissionOption[] = step.permission.options ?? DEFAULT_PERMISSION_OPTIONS;
    const toolCallId = `mock-tool-${++toolCallCounter}`;
    const res = await ctx.client.request(methods.client.session.requestPermission, {
      sessionId: ctx.sessionId,
      toolCall: { toolCallId, title: step.permission.tool, status: 'pending' },
      options,
    });
    const outcome = res.outcome;
    const chosen =
      outcome.outcome === 'selected' ? options.find((o) => o.optionId === outcome.optionId) : undefined;
    // A cancelled outcome or an unknown option id counts as a rejection.
    const rejected = chosen === undefined || chosen.kind.startsWith('reject');
    log({ dir: 'step', step: 'permission', tool: step.permission.tool, outcome, rejected });
    if (rejected && step.onReject === 'stop') return 'end_turn';
  } else if ('usage' in step) {
    const { inputTokens, outputTokens, costUsd } = step.usage;
    await update(ctx, {
      sessionUpdate: 'usage_update',
      used: inputTokens + outputTokens,
      size: USAGE_CONTEXT_SIZE,
      ...(costUsd === undefined ? {} : { cost: { amount: costUsd, currency: 'USD' } }),
    });
  } else if ('result' in step) {
    writeFileSync(path.join(ctx.cwd, RESULT_FILE), JSON.stringify(step.result, null, 2));
  } else if ('resultInText' in step) {
    await say(ctx, '```json\n' + JSON.stringify(step.resultInText, null, 2) + '\n```');
  } else if ('sleep' in step) {
    await sleep(step.sleep, ctx.signal);
  } else if ('hang' in step) {
    await new Promise<never>(() => {});
  } else if ('exit' in step) {
    log({ dir: 'step', step: 'exit', code: step.exit });
    process.exit(step.exit);
  } else if ('error' in step) {
    log({ dir: 'step', step: 'error', message: step.error.message });
    throw new RequestError(step.error.code ?? DEFAULT_ERROR_CODE, step.error.message);
  } else if ('switchModel' in step) {
    await update(ctx, {
      sessionUpdate: 'config_option_update',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          name: 'Model',
          type: 'select',
          currentValue: step.switchModel,
          options: [],
        } as never,
      ],
    });
  } else {
    return step.stop;
  }
  return undefined;
}

export async function runSteps(steps: Step[], ctx: StepContext): Promise<StopReason> {
  for (const step of steps) {
    if (ctx.signal.aborted) return 'cancelled';
    const stop = await raceAbort(ctx.signal, execute(step, ctx));
    if (stop === CANCELLED) return 'cancelled';
    if (stop !== undefined) return stop;
  }
  return 'end_turn';
}
