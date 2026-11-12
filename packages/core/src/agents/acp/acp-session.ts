import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type {
  AnyMessage,
  ClientConnection,
  InitializeResponse,
  McpServer,
  PromptResponse,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { AgentEvent, McpServerConfig, PermissionOption, PromptInput } from '@orchestra/protocol';
import { newId } from '../../util/ids.ts';
import { ensureInside, PathOutsideRootError } from '../../util/path-guard.ts';
import { killTree } from '../../util/process-tree.ts';
import { AgentCrashedError, AgentRequestError, ModelSelectionError, RunTimeoutError } from '../errors.ts';
import type { RunTimeoutKind } from '../errors.ts';
import type { AgentSession, PolicyVerdict, SessionHooks } from '../types.ts';
import type { AgentProcess } from './agent-process.ts';
import { EventQueue } from './event-queue.ts';
import { TerminalManager } from './terminals.ts';
import { mapStopReason, UpdateMapper } from './update-mapper.ts';

const CLIENT_NAME = 'orchestra';
// ACP's AUTH_REQUIRED error code.
const AUTH_REQUIRED = -32000;

export type SessionTimeouts = {
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  cancelGraceMs: number;
  startupTimeoutMs: number;
};

export type AcpSessionConfig = SessionTimeouts & {
  /** Real path of the worktree (fs/* and terminal cwd boundary). */
  root: string;
  hooks: SessionHooks;
  platform?: NodeJS.Platform;
};

type PromptRun = {
  queue: EventQueue<AgentEvent>;
  /** Aborted on cancel/timeout/close: pending permission questions are then answered `cancelled`. */
  cancel: AbortController;
  cancelRequested: boolean;
  timeout?: { kind: RunTimeoutKind; ms: number };
  /** The agent ignored session/cancel for the grace period and we killed it. */
  killed: boolean;
  settled: boolean;
  idleTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function unavailable(reason: string, data?: unknown): OrchestraError {
  return new OrchestraError(ErrorCodes.AgentUnavailable, reason, data);
}

export function isAuthRequired(e: unknown): boolean {
  return e instanceof RequestError && e.code === AUTH_REQUIRED;
}

function toMcpServer(s: McpServerConfig): McpServer {
  return {
    name: s.name,
    command: s.command,
    args: s.args ?? [],
    env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
  };
}

/**
 * Core's side of one ACP connection to one agent process. Owns the client-side handlers (fs/*,
 * terminal/*, permission), maps session/update into AgentEvents and enforces the prompt timeouts.
 */
export class AcpSession implements AgentSession {
  sessionId = '';
  readonly pid: number;
  model?: string;
  models?: string[];
  private modelConfigId?: string;
  private modeConfigId?: string;
  private readonly proc: AgentProcess;
  private readonly config: AcpSessionConfig;
  private readonly conn: ClientConnection;
  private readonly mapper = new UpdateMapper();
  private readonly terminals: TerminalManager;
  private run: PromptRun | undefined;
  /** Agent→core requests being served; the idle clock stops while the agent waits on us. */
  private inflight = 0;
  private closing: Promise<void> | undefined;
  private killedByUs = false;

  constructor(proc: AgentProcess, config: AcpSessionConfig) {
    this.proc = proc;
    this.pid = proc.pid;
    this.config = config;
    this.terminals = new TerminalManager({
      root: config.root,
      onTerminal: (req) => config.hooks.onTerminal(req),
      emit: (event) => this.run?.queue.push(event),
      platform: config.platform,
    });

    this.conn = this.buildClient().connect(this.tappedStream());
    void proc.ended.then(() => {
      // Pending requests (session/prompt above all) must fail even if a grandchild keeps stdout open.
      this.conn.close(new Error('agent process exited'));
      void this.terminals.killAll();
    });
  }

  // ---- startup -------------------------------------------------------------------------------------

  async initialize(): Promise<InitializeResponse> {
    const res = await this.startupCall(methods.agent.initialize, () =>
      this.conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: CLIENT_NAME, version: '0.0.0' },
      }),
    );
    if (res.protocolVersion !== PROTOCOL_VERSION) {
      throw unavailable('unsupported_protocol_version', {
        agent: res.protocolVersion,
        client: PROTOCOL_VERSION,
      });
    }
    return res;
  }

  authenticate(methodId: string): Promise<unknown> {
    return this.startupCall(methods.agent.authenticate, () =>
      this.conn.agent.request(methods.agent.authenticate, { methodId }),
    );
  }

  async newSession(cwd: string, mcpServers: McpServerConfig[]): Promise<void> {
    const res = await this.startupCall(methods.agent.session.new, () =>
      this.conn.agent.request(methods.agent.session.new, { cwd, mcpServers: mcpServers.map(toMcpServer) }),
    );
    this.sessionId = res.sessionId;
    const options = (res as Record<string, unknown>).configOptions as unknown[];
    this.extractModeOptions(options);
    this.extractModelOptions(options);
  }

  async loadSession(sessionId: string, cwd: string, mcpServers: McpServerConfig[]): Promise<void> {
    // Set first: the agent replays history as session/update for this id while the request runs.
    this.sessionId = sessionId;
    const res = await this.startupCall(methods.agent.session.load, () =>
      this.conn.agent.request(methods.agent.session.load, {
        sessionId,
        cwd,
        mcpServers: mcpServers.map(toMcpServer),
      }),
    );
    if (res && isRecord(res)) {
      const options = res.configOptions as unknown[];
      this.extractModeOptions(options);
      this.extractModelOptions(options);
    }
  }

  private findModeOption(options?: unknown[]): Record<string, unknown> | undefined {
    if (!Array.isArray(options)) return undefined;
    return (
      options.find((o): o is Record<string, unknown> => isRecord(o) && o['category'] === 'mode') ??
      options.find((o): o is Record<string, unknown> => isRecord(o) && o['id'] === 'mode')
    );
  }

  private extractModeOptions(options?: unknown[]): void {
    const option = this.findModeOption(options);
    if (!option) {
      this.modeConfigId = undefined;
      return;
    }
    this.modeConfigId = typeof option['id'] === 'string' ? option['id'] : 'mode';
  }

  private findModelOption(options?: unknown[]): Record<string, unknown> | undefined {
    if (!Array.isArray(options)) return undefined;
    return options.find(
      (o): o is Record<string, unknown> =>
        isRecord(o) && (o['category'] === 'model' || o['id'] === 'model'),
    );
  }

  private extractModelOptions(options?: unknown[]): void {
    const option = this.findModelOption(options);
    if (!option) {
      this.model = undefined;
      this.models = undefined;
      this.modelConfigId = undefined;
      return;
    }
    this.modelConfigId = typeof option['id'] === 'string' ? option['id'] : 'model';
    const val = typeof option['currentValue'] === 'string' ? option['currentValue'] : undefined;
    this.model = val && val !== 'default' ? val : undefined;
    if (this.model) {
      this.mapper.setKnownModel(this.model);
    }

    const rawOptions = option['options'];
    if (Array.isArray(rawOptions)) {
      const flattened: string[] = [];
      for (const item of rawOptions) {
        if (!isRecord(item)) continue;
        if (Array.isArray(item['options'])) {
          for (const sub of item['options']) {
            if (isRecord(sub) && typeof sub['value'] === 'string' && sub['value'] !== 'default') {
              flattened.push(sub['value']);
            }
          }
        } else if (typeof item['value'] === 'string' && item['value'] !== 'default') {
          flattened.push(item['value']);
        }
      }
      this.models = flattened;
    } else {
      this.models = undefined;
    }
  }

  async applyMode(mode: string): Promise<void> {
    if (!this.modeConfigId) {
      throw unavailable('mode_unavailable', { requested: mode, reason: 'no_mode_option' });
    }
    let res: Record<string, unknown>;
    try {
      res = (await this.startupCall(methods.agent.session.setConfigOption, () =>
        this.conn.agent.request(methods.agent.session.setConfigOption, {
          sessionId: this.sessionId,
          configId: this.modeConfigId!,
          value: mode,
        }),
      )) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof RequestError || err instanceof AgentRequestError) {
        throw unavailable('mode_unavailable', {
          requested: mode,
          message: err.message,
          data: (err as { data?: unknown }).data,
        });
      }
      throw err;
    }
    const configOptions = res?.['configOptions'];
    const opts = Array.isArray(configOptions) ? configOptions : undefined;
    const modeOption = this.findModeOption(opts);
    const actual = typeof modeOption?.['currentValue'] === 'string' ? modeOption['currentValue'] : undefined;
    if (actual !== mode) {
      throw unavailable('mode_unavailable', { requested: mode, actual });
    }
    if (opts) {
      this.extractModeOptions(opts);
      if (this.findModelOption(opts)) this.extractModelOptions(opts);
    }
  }

  async applyModel(model: string): Promise<void> {
    if (!this.modelConfigId) {
      throw new ModelSelectionError('model_unsupported', model);
    }
    this.mapper.setKnownModel(model);
    let res: Record<string, unknown>;
    try {
      res = (await this.startupCall(methods.agent.session.setConfigOption, () =>
        this.conn.agent.request(methods.agent.session.setConfigOption, {
          sessionId: this.sessionId,
          configId: this.modelConfigId!,
          value: model,
        }),
      )) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof ModelSelectionError) throw err;
      if (err instanceof RequestError || err instanceof AgentRequestError) {
        const data = (err as { data?: unknown }).data;
        const details = isRecord(data) ? data['details'] : data;
        throw new ModelSelectionError('model_unavailable', model, undefined, details);
      }
      throw err;
    }
    const configOptions = res?.['configOptions'];
    const modelOption = this.findModelOption(Array.isArray(configOptions) ? configOptions : undefined);
    const actual = typeof modelOption?.['currentValue'] === 'string' ? modelOption['currentValue'] : undefined;
    if (actual !== model) {
      throw new ModelSelectionError('model_mismatch', model, actual);
    }
    if (modelOption && Array.isArray(configOptions)) {
      this.extractModelOptions(configOptions);
      if (this.findModeOption(configOptions)) this.extractModeOptions(configOptions);
    } else {
      this.model = model;
    }
  }

  /**
   * Runs one startup request, bounded by `startupTimeoutMs` and by the process dying. A JSON-RPC error
   * from the agent is rethrown as is (callers inspect auth errors); other failures become
   * `OrchestraError(AgentUnavailable)`.
   */
  private async startupCall<T>(method: string, call: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(unavailable('startup_timeout', { method, timeoutMs: this.config.startupTimeoutMs })),
        this.config.startupTimeoutMs,
      );
    });
    const exited = this.proc.ended.then((info): never => {
      throw unavailable('agent_exited', { method, ...info, stderrTail: this.proc.stderrTail() });
    });
    try {
      return await Promise.race([call(), timedOut, exited]);
    } catch (e) {
      if (e instanceof OrchestraError) throw e;
      if (!this.proc.alive) {
        const info = await this.proc.ended;
        throw unavailable('agent_exited', { method, ...info, stderrTail: this.proc.stderrTail() });
      }
      if (e instanceof RequestError) throw e;
      throw unavailable('startup_failed', { method, message: (e as Error).message });
    } finally {
      clearTimeout(timer);
      exited.catch(() => {});
    }
  }

  // ---- AgentSession --------------------------------------------------------------------------------

  async *prompt(input: PromptInput, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    if (this.run) throw new Error('a prompt is already running in this session');
    if (this.closing) throw new Error('session is closed');
    if (!this.proc.alive) {
      if (this.killedByUs) throw new Error('the agent process was killed after a timeout or cancel');
      const info = await this.proc.ended;
      throw new AgentCrashedError(info.exitCode, info.signal, this.proc.stderrTail());
    }
    const run: PromptRun = {
      queue: new EventQueue(),
      cancel: new AbortController(),
      cancelRequested: false,
      killed: false,
      settled: false,
    };
    this.run = run;
    this.mapper.startTurn();
    run.hardTimer = setTimeout(() => this.onTimeout(run, 'hard'), this.config.hardTimeoutMs);
    this.armIdle(run);

    const request = this.conn.agent.request(methods.agent.session.prompt, {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: input.text }],
    });
    void this.settle(run, request);
    const onAbort = () => this.requestCancel(run);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      yield* run.queue;
    } finally {
      signal.removeEventListener('abort', onAbort);
      // The consumer stopped early: end the turn rather than let the agent keep working unobserved.
      if (!run.settled) this.requestCancel(run);
    }
  }

  async cancel(): Promise<void> {
    if (this.run) this.requestCancel(this.run);
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.run?.cancel.abort();
      await this.terminals.killAll();
      await this.proc.kill();
      this.conn.close();
    })();
    return this.closing;
  }

  // ---- prompt lifecycle ----------------------------------------------------------------------------

  private async settle(run: PromptRun, request: Promise<PromptResponse>): Promise<void> {
    let response: PromptResponse | undefined;
    let error: unknown;
    try {
      response = await request;
    } catch (e) {
      error = e;
    }
    const connectionLost = response === undefined && (this.conn.signal.aborted || !this.proc.alive);
    if (connectionLost) {
      // Report the exit only once the process is really gone (and stderr drained); a process that
      // closed its stdout but kept running is killed.
      await this.proc.kill();
    }
    run.settled = true;
    clearTimeout(run.idleTimer);
    clearTimeout(run.hardTimer);
    clearTimeout(run.graceTimer);
    if (this.run === run) this.run = undefined;

    const { queue } = run;
    const done = (stopReason: Extract<AgentEvent, { kind: 'done' }>['stopReason']) =>
      queue.push({ kind: 'done', stopReason, finalText: this.mapper.finalText });

    if (run.timeout) {
      done('error');
      queue.fail(new RunTimeoutError(run.timeout.kind, run.timeout.ms, run.killed));
    } else if (response !== undefined) {
      done(mapStopReason(response.stopReason));
      queue.end();
    } else if (connectionLost) {
      if (run.killed || this.closing) {
        done('cancelled');
        queue.end();
      } else {
        const info = this.proc.exitInfo ?? { exitCode: null, signal: null };
        queue.fail(new AgentCrashedError(info.exitCode, info.signal, this.proc.stderrTail()));
      }
    } else if (run.cancelRequested) {
      // Some agents answer a cancelled turn with an error instead of stopReason "cancelled".
      done('cancelled');
      queue.end();
    } else if (isAuthRequired(error)) {
      queue.fail(unavailable('not_authenticated', { method: methods.agent.session.prompt }));
    } else {
      const e = error as { message?: string; code?: number; data?: unknown };
      queue.fail(
        new AgentRequestError(methods.agent.session.prompt, e.message ?? String(error), e.code, e.data),
      );
    }
  }

  private armIdle(run: PromptRun): void {
    clearTimeout(run.idleTimer);
    run.idleTimer = undefined;
    if (run.settled || run.timeout || this.inflight > 0) return;
    run.idleTimer = setTimeout(() => this.onTimeout(run, 'idle'), this.config.idleTimeoutMs);
  }

  private onTimeout(run: PromptRun, kind: RunTimeoutKind): void {
    // After a cancel the grace kill already bounds the turn; do not relabel it as a timeout.
    if (run.settled || run.timeout || run.cancelRequested) return;
    run.timeout = { kind, ms: kind === 'idle' ? this.config.idleTimeoutMs : this.config.hardTimeoutMs };
    clearTimeout(run.idleTimer);
    clearTimeout(run.hardTimer);
    this.requestCancel(run);
  }

  /** session/cancel, then kill the process tree if the turn has not ended after the grace period. */
  private requestCancel(run: PromptRun): void {
    if (run.settled || run.cancelRequested) return;
    run.cancelRequested = true;
    run.cancel.abort();
    this.conn.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {});
    run.graceTimer = setTimeout(() => {
      if (run.settled) return;
      run.killed = true;
      this.killedByUs = true;
      void killTree(this.pid, this.config.platform);
    }, this.config.cancelGraceMs);
  }

  // ---- wire ----------------------------------------------------------------------------------------

  /**
   * session/update is handled here, in wire order, before the SDK sees the message: the SDK
   * dispatches notifications asynchronously, so the last updates of a turn could otherwise be
   * processed after the session/prompt response that follows them.
   */
  private tappedStream() {
    const raw = ndJsonStream(this.proc.stdinWeb(), this.proc.stdoutWeb());
    const tap = new TransformStream<AnyMessage, AnyMessage>({
      transform: (message, controller) => {
        this.onWireMessage(message);
        controller.enqueue(message);
      },
    });
    return { writable: raw.writable, readable: raw.readable.pipeThrough(tap) };
  }

  private onWireMessage(message: unknown): void {
    if (this.run) this.armIdle(this.run);
    if (!isRecord(message) || message.method !== methods.client.session.update || 'id' in message) return;
    const params = message.params;
    if (!isRecord(params) || params.sessionId !== this.sessionId || this.sessionId === '') return;
    const events = this.mapper.map(params.update);
    if (events === null) {
      try {
        this.config.hooks.onUnmappedUpdate?.(params.update);
      } catch {
        // Transcript hook failures must not break the session.
      }
      return;
    }
    for (const event of events) this.run?.queue.push(event);
  }

  private buildClient() {
    return (
      client({ name: CLIENT_NAME })
        // Handled in the tap (see tappedStream); registered so the SDK does not reject it.
        .onNotification(methods.client.session.update, () => {})
        .onRequest(methods.client.session.requestPermission, (ctx) =>
          this.served(() => this.onPermission(ctx.params, ctx.signal)),
        )
        .onRequest(methods.client.fs.readTextFile, ({ params }) =>
          this.served(async () => {
            this.assertSession(params.sessionId);
            const file = await this.guardFile(params.path, (p) => this.config.hooks.onFsRead(p), 'read');
            let text: string;
            try {
              text = await readFile(file, 'utf8');
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'ENOENT')
                throw RequestError.resourceNotFound(params.path);
              throw RequestError.internalError(undefined, (e as Error).message);
            }
            if (params.line != null || params.limit != null) {
              const start = Math.max(0, (params.line ?? 1) - 1);
              const lines = text.split('\n');
              text = lines.slice(start, params.limit == null ? undefined : start + params.limit).join('\n');
            }
            return { content: text };
          }),
        )
        .onRequest(methods.client.fs.writeTextFile, ({ params }) =>
          this.served(async () => {
            this.assertSession(params.sessionId);
            const file = await this.guardFile(params.path, (p) => this.config.hooks.onFsWrite(p), 'write');
            try {
              await mkdir(path.dirname(file), { recursive: true });
              await writeFile(file, params.content, 'utf8');
            } catch (e) {
              throw RequestError.internalError(undefined, (e as Error).message);
            }
            return {};
          }),
        )
        .onRequest(methods.client.terminal.create, ({ params }) =>
          this.served(() => {
            this.assertSession(params.sessionId);
            return this.terminals.create(params);
          }),
        )
        .onRequest(methods.client.terminal.output, ({ params }) =>
          this.served(() => {
            this.assertSession(params.sessionId);
            return this.terminals.output(params.terminalId);
          }),
        )
        .onRequest(methods.client.terminal.waitForExit, ({ params }) =>
          this.served(() => {
            this.assertSession(params.sessionId);
            return this.terminals.waitForExit(params.terminalId);
          }),
        )
        .onRequest(methods.client.terminal.kill, ({ params }) =>
          this.served(async () => {
            this.assertSession(params.sessionId);
            await this.terminals.kill(params.terminalId);
            return {};
          }),
        )
        .onRequest(methods.client.terminal.release, ({ params }) =>
          this.served(async () => {
            this.assertSession(params.sessionId);
            await this.terminals.release(params.terminalId);
            return {};
          }),
        )
    );
  }

  private async served<T>(work: () => T | Promise<T>): Promise<T> {
    this.inflight++;
    if (this.run) this.armIdle(this.run);
    try {
      return await work();
    } finally {
      this.inflight--;
      if (this.run) this.armIdle(this.run);
    }
  }

  private assertSession(sessionId: string): void {
    if (sessionId !== this.sessionId)
      throw RequestError.invalidParams(undefined, `unknown session ${sessionId}`);
  }

  private async guardFile(
    requested: string,
    hook: (p: string) => PolicyVerdict | Promise<PolicyVerdict>,
    op: 'read' | 'write',
  ): Promise<string> {
    let file: string;
    try {
      file = ensureInside(this.config.root, requested, { platform: this.config.platform });
    } catch (e) {
      if (e instanceof PathOutsideRootError) throw RequestError.invalidParams(undefined, e.message);
      throw RequestError.internalError(undefined, (e as Error).message);
    }
    let verdict: PolicyVerdict;
    try {
      verdict = await hook(file);
    } catch {
      verdict = 'deny';
    }
    if (verdict !== 'allow')
      throw RequestError.invalidRequest(undefined, `${op} denied by policy: ${requested}`);
    return file;
  }

  private async onPermission(
    params: { toolCall: { toolCallId: string; title?: string | null }; options: PermissionOption[] },
    requestSignal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
    const options = params.options.map(({ optionId, name, kind }) => ({ optionId, name, kind }));
    const req = {
      id: newId(),
      tool: params.toolCall.title ?? params.toolCall.toolCallId,
      detail: params.toolCall,
      options,
    };
    const run = this.run;
    run?.queue.push({ kind: 'permission_request', ...req });
    const signal = run ? AbortSignal.any([requestSignal, run.cancel.signal]) : requestSignal;
    if (signal.aborted) return cancelled;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const decision = await Promise.race([this.config.hooks.onPermission(req, signal), aborted]);
      if (decision === undefined || signal.aborted || 'cancelled' in decision) return cancelled;
      if (!options.some((o) => o.optionId === decision.optionId)) return cancelled;
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    } catch {
      return cancelled;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
}
