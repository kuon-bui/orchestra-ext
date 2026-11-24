import { realpathSync } from 'node:fs';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { AgentEvent, ConfigV1, ModelSource, RunKind, SessionMode } from '@orchestra/protocol';
import { SERVICE_MESSAGE_DETECTORS } from '../agents/agy-executable.ts';
import type { AgentAdapter, AgentSession, SessionHooks } from '../agents/types.ts';
import type { BudgetTracker } from '../policy/budget-tracker.ts';
import { permissionModeOf } from '../policy/permission-broker.ts';
import type { PermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { Store } from '../store/index.ts';
import type { TranscriptRecord, TranscriptWriter } from '../store/transcript.ts';
import type { Clock } from '../util/clock.ts';
import type { EventBus } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import type { Logger } from '../util/log.ts';
import { redactSecrets } from '../util/redact.ts';
import { createOutputCoalescer } from './output-coalescer.ts';
import type { OutputCoalescer } from './output-coalescer.ts';
import { classifyRunEnd } from './run-outcome.ts';
import type { RunOutcome } from './run-outcome.ts';

export type { RunErrorKind, RunOutcome } from './run-outcome.ts';

const COALESCE_WINDOW_MS = 50;

export type RunManagerOptions = {
  store: Store;
  registry: Map<string, AgentAdapter>;
  broker: PermissionBroker;
  /** Opens the transcript file of a run (one writer per run). */
  transcripts: (runId: string) => TranscriptWriter;
  bus: EventBus;
  logger: Logger;
  clock: Clock;
  /** Text coalescing window; spec §9 says about 50 ms. */
  coalesceMs?: number;
  budgetTracker?: BudgetTracker;
};

export type StartRunInput = {
  taskId: string;
  subtaskId?: string;
  kind: RunKind;
  agentId: string;
  /** The worktree the agent works in. */
  cwd: string;
  mode: SessionMode;
  prompt: string;
  model?: string;
  modelSource?: ModelSource;
  fallbackFrom?: string;
  ignoredPreferredModel?: string;
  timeouts?: { idleTimeoutMs?: number; hardTimeoutMs?: number };
  /**
   * Called with the final text when the turn ends normally (`end_turn`). A returned prompt is sent once more in the
   * same session, so the agent keeps what it has read; the run's outcome is that second turn. At most one follow-up.
   * The hard timeout applies per prompt, so a run with a follow-up can take up to twice `hardTimeoutMs`.
   */
  followUp?: (finalText: string) => string | undefined;
};

export type RunHandle = {
  runId: string;
  /** Settles when the run reached a terminal state; never rejects. */
  done: Promise<RunOutcome>;
};

/** The per-run timeouts of the config (`limits`, in seconds) in the shape `StartRunInput` takes. */
export function runTimeouts(config: ConfigV1): NonNullable<StartRunInput['timeouts']> {
  const ms = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000);
  return {
    idleTimeoutMs: ms(config.limits?.runIdleTimeoutSec),
    hardTimeoutMs: ms(config.limits?.runHardTimeoutSec),
  };
}

/**
 * An agent can answer a turn with an account notice instead of working (agy: "This service has been disabled
 * ..."), and still end the turn normally. Such a turn, with no tool call, is the agent being unavailable, not a result.
 */
function withServiceMessage(agentId: string, toolCalls: number, outcome: RunOutcome): RunOutcome {
  if (outcome.state !== 'succeeded' || toolCalls > 0) return outcome;
  const detect = Object.hasOwn(SERVICE_MESSAGE_DETECTORS, agentId) ? SERVICE_MESSAGE_DETECTORS[agentId] : undefined;
  const text = detect?.(outcome.finalText);
  if (text === undefined) return outcome;
  return {
    state: 'failed',
    stopReason: `service_message: ${text}`,
    finalText: outcome.finalText,
    error: { kind: 'unavailable', message: 'service_message', detail: { text } },
  };
}

type ActiveRun = { controller: AbortController; cancelRequested: boolean; done: Promise<RunOutcome> };
type DoneEvent = Extract<AgentEvent, { kind: 'done' }>;

/**
 * Runs one agent turn end to end and persists it: the `runs` row lifecycle, the transcript, and the
 * aggregated `run.*` events. It owns `runs.state`; task and subtask state belongs to TaskService.
 */
export class RunManager {
  private readonly store: Store;
  private readonly registry: Map<string, AgentAdapter>;
  private readonly broker: PermissionBroker;
  private readonly openTranscript: (runId: string) => TranscriptWriter;
  private readonly publisher: EventPublisher;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly coalesceMs: number;
  private readonly budgetTracker?: BudgetTracker;
  private readonly active = new Map<string, ActiveRun>();

  constructor(options: RunManagerOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.broker = options.broker;
    this.openTranscript = options.transcripts;
    this.publisher = createEventPublisher(options.store, options.bus);
    this.logger = options.logger;
    this.clock = options.clock;
    this.coalesceMs = options.coalesceMs ?? COALESCE_WINDOW_MS;
    this.budgetTracker = options.budgetTracker;
  }

  /** Throws only when the run row cannot be created (for example an unknown task). */
  start(input: StartRunInput): RunHandle {
    const runId = newId();
    this.store.runs.insert({
      id: runId,
      taskId: input.taskId,
      subtaskId: input.subtaskId,
      kind: input.kind,
      agentId: input.agentId,
      state: 'queued',
      modelRequested: input.model,
      modelSource: input.modelSource,
    });
    const active: ActiveRun = {
      controller: new AbortController(),
      cancelRequested: false,
      done: Promise.resolve(undefined as never),
    };
    this.active.set(runId, active);
    active.done = this.execute(runId, input, active).finally(() => this.active.delete(runId));
    return { runId, done: active.done };
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  /**
   * Asks the agent to stop and resolves once the run has ended (after the adapter's grace period an
   * unresponsive agent is killed). A run that is still starting is cancelled as soon as its session
   * is open. Unknown or finished runs are ignored.
   */
  async cancel(runId: string): Promise<void> {
    const run = this.active.get(runId);
    if (!run) return;
    run.cancelRequested = true;
    run.controller.abort();
    await run.done;
  }

  private async execute(runId: string, input: StartRunInput, active: ActiveRun): Promise<RunOutcome> {
    const log = this.logger.child({ runId, taskId: input.taskId, agentId: input.agentId });
    let transcript: TranscriptWriter | undefined;
    let coalescer: OutputCoalescer | undefined;
    let session: AgentSession | undefined;
    let done: DoneEvent | undefined;
    let error: unknown;
    let partialText = '';
    let toolCalls = 0;

    const note = (record: Omit<TranscriptRecord, 'ts'>): void => {
      try {
        transcript?.write({ ts: this.clock.now(), ...record });
      } catch (e) {
        log.warn('transcript write failed', { error: String(e) });
      }
    };

    try {
      transcript = this.openTranscript(runId);
      this.begin(runId, input);
      const adapter = this.registry.get(input.agentId);
      if (!adapter)
        throw new OrchestraError(ErrorCodes.AgentUnavailable, 'unknown_agent', { agentId: input.agentId });
      const worktree = realpathSync.native(input.cwd);

      const out = createOutputCoalescer({
        clock: this.clock,
        windowMs: this.coalesceMs,
        emit: (batch) => this.publishOutput(runId, input.taskId, batch, transcript, log),
      });
      coalescer = out;
      const permissionMode = this.broker.effectiveMode?.(input.mode) ?? permissionModeOf(input.mode);
      const policy = this.broker.hooksFor({
        runId,
        taskId: input.taskId,
        mode: input.mode,
        permissionMode,
        worktree,
        signal: active.controller.signal,
      });
      // Events the broker records must not overtake text the agent produced before asking.
      const hooks: SessionHooks = {
        ...policy,
        onPermission: (req, signal) => {
          out.flush();
          return policy.onPermission(req, signal);
        },
        onTerminal: (req) => {
          out.flush();
          return policy.onTerminal(req);
        },
        onProcess: (pid) => {
          this.store.runs.update(runId, { pid });
        },
        onStderr: (line) => note({ dir: 'event', data: { kind: 'stderr', line } }),
        onUnmappedUpdate: (update) => note({ dir: 'event', data: { kind: 'unmapped_update', update } }),
      };

      session = await adapter.startSession(
        { cwd: input.cwd, mode: input.mode, permissionMode, model: input.model, timeouts: input.timeouts },
        hooks,
      );
      this.store.runs.update(runId, {
        sessionId: session.sessionId,
        // A headless session has no process before its first prompt (pid 0): stays unset until `onProcess`.
        ...(session.pid > 0 ? { pid: session.pid } : {}),
        state: 'running',
        model: session.model ?? null,
      });

      if (active.cancelRequested) {
        done = { kind: 'done', stopReason: 'cancelled', finalText: '' };
      } else {
        const turn = async (text: string): Promise<void> => {
          done = undefined;
          partialText = '';
          note({ dir: 'in', data: { kind: 'prompt', text } });
          // Iterate to the end even after `done`: a timeout is thrown after it.
          for await (const event of session!.prompt({ text }, active.controller.signal)) {
            note({ dir: 'event', data: event });
            if (event.kind === 'done') done = event;
            else if (event.kind === 'tool_call') toolCalls++;
            else if (event.kind === 'message' && event.channel === 'answer') partialText += event.text;
            out.push(event);
          }
        };
        await turn(input.prompt);
        const ended = done as DoneEvent | undefined;
        const next =
          ended?.stopReason === 'end_turn' && !active.cancelRequested && !active.controller.signal.aborted
            ? input.followUp?.(ended.finalText)
            : undefined;
        if (next !== undefined) {
          log.info('run: follow-up prompt in the same session');
          await turn(next);
        }
      }
    } catch (e) {
      error = e;
    }

    try {
      coalescer?.flush();
    } catch (e) {
      log.error('final output flush failed', { error: String(e) });
    }
    try {
      await session?.close();
    } catch (e) {
      log.warn('closing the agent session failed', { error: String(e) });
    }

    const outcome = withServiceMessage(input.agentId, toolCalls, classifyRunEnd({ done, error, partialText }));
    try {
      this.finish(runId, input, outcome);
    } catch (e) {
      log.error('could not persist the end of the run', { error: String(e) });
    }
    note({
      dir: 'event',
      data: { kind: 'run_end', state: outcome.state, stopReason: outcome.stopReason, error: outcome.error },
    });
    try {
      transcript?.close();
    } catch (e) {
      log.warn('closing the transcript failed', { error: String(e) });
    }
    if (outcome.error) log.warn('run ended with an error', { state: outcome.state, error: outcome.error });
    else log.info('run ended', { state: outcome.state, stopReason: outcome.stopReason });
    return outcome;
  }

  private begin(runId: string, input: StartRunInput): void {
    const now = this.clock.now();
    const subtask = input.subtaskId ? this.store.subtasks.get(input.subtaskId) : undefined;
    const prevRun = input.fallbackFrom ? this.store.runs.get(input.fallbackFrom) : undefined;
    const oldModel = prevRun ? (prevRun.model ?? prevRun.modelRequested ?? null) : undefined;
    this.publisher.transact((append) => {
      this.store.runs.update(runId, { state: 'starting', startedAt: now });
      append({
        taskId: input.taskId,
        runId,
        type: 'run.started',
        ts: now,
        payload: {
          kind: input.kind,
          agentId: input.agentId,
          subtaskId: input.subtaskId,
          ...(subtask?.key ? { key: subtask.key } : {}),
          mode: input.mode,
          model: input.model ?? null,
          modelSource: input.modelSource,
          ...(input.fallbackFrom ? { fallbackFrom: input.fallbackFrom } : {}),
          ...(oldModel !== undefined ? { oldModel } : {}),
          ...(input.ignoredPreferredModel ? { ignoredPreferredModel: input.ignoredPreferredModel } : {}),
        },
      });
    });
  }

  /** One transaction per flush: the aggregated events plus the usage totals they carry. */
  private publishOutput(
    runId: string,
    taskId: string,
    batch: AgentEvent[],
    transcript: TranscriptWriter | undefined,
    log: Logger,
  ): void {
    try {
      this.publisher.transact((append) => {
        for (const event of batch) {
          append({ taskId, runId, type: 'run.output', ts: this.clock.now(), payload: event });
          if (event.kind === 'usage') {
            // Agents report running totals for the session, so the latest value replaces the old one.
            this.store.runs.update(runId, {
              costUsd: event.costUsd,
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
            });
            this.budgetTracker?.recordUsage(taskId, runId, event).catch((err) => {
              log.warn('budget tracker failed to record usage', { taskId, runId, error: String(err) });
            });
          } else if (event.kind === 'model_changed') {
            const currentRun = this.store.runs.get(runId);
            const from = currentRun?.model ?? currentRun?.modelRequested ?? null;
            const to = event.model;
            const subtask = currentRun?.subtaskId ? this.store.subtasks.get(currentRun.subtaskId) : undefined;
            this.store.runs.update(runId, { model: to });
            append({
              taskId,
              runId,
              type: 'run.model_changed',
              ts: this.clock.now(),
              payload: {
                from,
                to,
                reason: 'agent',
                ...(currentRun?.kind ? { kind: currentRun.kind } : {}),
                ...(subtask?.key ? { key: subtask.key } : {}),
              },
            });
          }
        }
      });
      transcript?.flush();
    } catch (e) {
      // Losing an output event must not abort a run that is otherwise fine; the transcript has it.
      log.error('could not persist run output', { error: String(e) });
    }
  }

  private finish(runId: string, input: StartRunInput, outcome: RunOutcome): void {
    const now = this.clock.now();
    this.publisher.transact((append) => {
      this.store.runs.update(runId, {
        state: outcome.state,
        stopReason: outcome.stopReason,
        finalText: redactSecrets(outcome.finalText),
        endedAt: now,
      });
      append({
        taskId: input.taskId,
        runId,
        type: 'run.ended',
        ts: now,
        payload: { state: outcome.state, stopReason: outcome.stopReason, error: outcome.error },
      });
    });
  }
}
