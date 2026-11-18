import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthMethod, InitializeResponse } from '@agentclientprotocol/sdk';
import { OrchestraError } from '@orchestra/protocol';
import type { AgentCapabilities, HealthStatus, PermissionMode } from '@orchestra/protocol';
import { CommandResolutionError, resolveCommand } from '../../util/which.ts';
import type { ResolvedCommand } from '../../util/which.ts';
import type { AgentAdapter, PreparedEnv, PrepareMode, SessionHooks, StartSessionOptions } from '../types.ts';
import { AgentProcess } from './agent-process.ts';
import { AcpSession, isAuthRequired, unavailable } from './acp-session.ts';
import type { SessionTimeouts } from './acp-session.ts';

export type AcpAdapterOptions = {
  id: string;
  /** Executable name (resolved on PATH, PATHEXT on Windows) or absolute path. */
  command: string;
  args?: string[];
  /** Merged over `process.env` for the agent process. */
  env?: Record<string, string>;
  /** No message from the agent for this long during a prompt → timeout. Default 300 s (spec §12). */
  idleTimeoutMs?: number;
  /** Whole prompt turn limit. Default 1800 s (spec §12). */
  hardTimeoutMs?: number;
  /** Wait after session/cancel before killing the process tree. Default 10 s (spec §13). */
  cancelGraceMs?: number;
  /** Bound on each startup request (initialize, authenticate, session/new|load). Default 60 s. */
  startupTimeoutMs?: number;
  platform?: NodeJS.Platform;
  hint?: string;
  sessionModes?: Partial<Record<PermissionMode, string>>;
  /**
   * Extra env computed before each launch (merged over `env`). A `problem` makes `healthCheck` report
   * not ready without launching; `startSession` launches without the extra env. `mode` says who asks: a health
   * probe, an explicit check, or a launch (only that one may wait for an install).
   */
  prepareEnv?: (mode: PrepareMode) => Promise<PreparedEnv>;
};

const DEFAULTS: SessionTimeouts = {
  idleTimeoutMs: 300_000,
  hardTimeoutMs: 1_800_000,
  cancelGraceMs: 10_000,
  startupTimeoutMs: 60_000,
};

const DENY_ALL: SessionHooks = {
  onPermission: async () => ({ cancelled: true }),
  onFsRead: () => 'deny',
  onFsWrite: () => 'deny',
  onTerminal: () => 'deny',
};

// "terminal" auth methods are run by the client as an interactive TUI and must not be passed to
// `authenticate`; Orchestra only uses the agent-handled kind.
function agentAuthMethod(methods: AuthMethod[] | undefined): string | undefined {
  return methods?.find((m) => !('type' in m) || m.type === undefined || (m.type as string) === 'agent')?.id;
}

/** `AgentAdapter` for agents speaking ACP v1 over stdio: one child process per session. */
export class AcpAdapter implements AgentAdapter {
  readonly id: string;
  private caps: AgentCapabilities = { loadSession: false, permissions: true, usage: true, streaming: true };
  private readonly options: AcpAdapterOptions;
  private readonly timeouts: SessionTimeouts;

  constructor(options: AcpAdapterOptions) {
    this.id = options.id;
    this.options = options;
    this.timeouts = {
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      hardTimeoutMs: options.hardTimeoutMs ?? DEFAULTS.hardTimeoutMs,
      cancelGraceMs: options.cancelGraceMs ?? DEFAULTS.cancelGraceMs,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULTS.startupTimeoutMs,
    };
  }

  get capabilities(): AgentCapabilities {
    return this.caps;
  }

  /**
   * Installed = the command resolves; ready = the agent answers `initialize`. Login is not probed. `mode` is
   * `check` for an explicit check of this agent (which may start an install in the background), `probe` otherwise.
   */
  async healthCheck(mode: Exclude<PrepareMode, 'launch'> = 'probe'): Promise<HealthStatus> {
    const prepared = await this.prepare(mode);
    if (prepared.problem) {
      return {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: prepared.problem.detail,
        hint: prepared.problem.hint,
        ...(prepared.problem.deferred ? { installOnLaunch: true } : {}),
      };
    }
    const extraEnv = prepared.env;
    const hint = prepared.hint ?? this.options.hint;
    let command: ResolvedCommand;
    try {
      command = this.resolve(extraEnv);
    } catch (e) {
      return {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: (e as Error).message,
        hint: this.options.hint ?? `Install the ACP adapter for "${this.id}" or fix its command in the Orchestra config.`,
      };
    }
    let session: AcpSession | undefined;
    try {
      const root = realpathSync.native(os.tmpdir());
      session = await this.launch(command, root, DENY_ALL, root, {}, extraEnv);
      const init = await session.initialize();
      this.learn(init);

      let authenticated: boolean | 'unknown' = 'unknown';
      let ready = true;
      let detail: string | undefined;

      try {
        await session.newSession(root, []);
        authenticated = true;
      } catch (authErr) {
        if (isAuthRequired(authErr)) {
          authenticated = false;
          ready = false;
          detail = 'authentication required';
        }
      }

      return {
        ready,
        installed: true,
        authenticated,
        version: init.agentInfo?.version,
        models: session.models,
        ...(detail ? { detail, hint } : {}),
      };
    } catch (e) {
      const isAuth = isAuthRequired(e);
      return {
        ready: false,
        installed: true,
        authenticated: isAuth ? false : 'unknown',
        detail:
          e instanceof OrchestraError ? `${e.message} ${JSON.stringify(e.data ?? {})}` : (e as Error).message,
        hint,
      };
    } finally {
      await session?.close();
    }
  }

  /**
   * Spawns the agent in `opts.cwd`, runs `initialize` and opens (or loads) the ACP session.
   * `authenticate` is only sent when the agent rejects session creation with AUTH_REQUIRED.
   * Failures throw `OrchestraError(AgentUnavailable, reason)` — reason `not_authenticated` when
   * login is missing — and leave no process behind.
   */
  async startSession(opts: StartSessionOptions, hooks: SessionHooks): Promise<AcpSession> {
    if (!path.isAbsolute(opts.cwd)) throw new TypeError(`session cwd must be absolute: ${opts.cwd}`);
    // A problem was reported by the health check; the agent may still manage on its own. A launch is the one
    // preparation that installs what is missing (the one-time Claude Code download) and waits for it.
    const prepared = await this.prepare('launch');
    const extraEnv = prepared.env;
    const hint = prepared.hint ?? this.options.hint;
    let command: ResolvedCommand;
    try {
      command = this.resolve(extraEnv);
    } catch (e) {
      throw unavailable('command_not_found', {
        command: this.options.command,
        message: (e as Error).message,
      });
    }
    const root = realpathSync.native(opts.cwd);
    const session = await this.launch(command, root, hooks, opts.cwd, opts.timeouts, extraEnv);
    try {
      hooks.onProcess?.(session.pid);
      const init = await session.initialize();
      this.learn(init);
      await this.open(session, init, opts, hint);
      return session;
    } catch (e) {
      await session.close();
      throw e;
    }
  }

  private async open(
    session: AcpSession,
    init: InitializeResponse,
    opts: StartSessionOptions,
    hint: string | undefined,
  ): Promise<void> {
    await this.establishSession(session, init, opts, hint);
    if (this.options.sessionModes !== undefined) {
      const permMode = opts.permissionMode ?? (opts.mode === 'read_only' ? 'read_only' : 'ask');
      const targetMode = this.options.sessionModes[permMode];
      if (!targetMode) {
        throw unavailable('mode_unavailable', {
          permissionMode: permMode,
          reason: 'unmapped_permission_mode',
        });
      }
      await session.applyMode(targetMode);
    }
    if (opts.model) {
      await session.applyModel(opts.model);
    }
  }

  private async establishSession(
    session: AcpSession,
    init: InitializeResponse,
    opts: StartSessionOptions,
    hint: string | undefined,
  ): Promise<void> {
    const mcpServers = opts.mcpServers ?? [];
    if (opts.resumeSessionId !== undefined && this.caps.loadSession) {
      try {
        await session.loadSession(opts.resumeSessionId, opts.cwd, mcpServers);
        return;
      } catch (e) {
        if (e instanceof OrchestraError) throw e;
        // The agent no longer knows that session: start a fresh one (spec §5, session/load).
      }
    }
    try {
      await session.newSession(opts.cwd, mcpServers);
      return;
    } catch (e) {
      if (!isAuthRequired(e)) throw this.asUnavailable(e);
    }
    const methodId = agentAuthMethod(init.authMethods);
    if (methodId === undefined) {
      throw unavailable('not_authenticated', {
        agentId: this.id,
        hint,
        reason: 'no usable auth method',
      });
    }
    try {
      await session.authenticate(methodId);
    } catch (e) {
      if (e instanceof OrchestraError) throw e;
      throw unavailable('not_authenticated', {
        agentId: this.id,
        hint,
        methodId,
        message: (e as Error).message,
      });
    }
    try {
      await session.newSession(opts.cwd, mcpServers);
    } catch (e) {
      if (isAuthRequired(e)) {
        throw unavailable('not_authenticated', {
          agentId: this.id,
          hint,
          methodId,
        });
      }
      throw this.asUnavailable(e);
    }
  }

  private asUnavailable(e: unknown): OrchestraError {
    if (e instanceof OrchestraError) return e;
    const err = e as { message?: string; code?: number };
    return unavailable('session_failed', { message: err.message ?? String(e), code: err.code });
  }

  private learn(init: InitializeResponse): void {
    this.caps = { ...this.caps, loadSession: init.agentCapabilities?.loadSession === true };
  }

  private async prepare(mode: PrepareMode): Promise<PreparedEnv> {
    if (!this.options.prepareEnv) return {};
    try {
      return await this.options.prepareEnv(mode);
    } catch (e) {
      return {
        problem: {
          detail: `cannot prepare the agent environment: ${(e as Error).message}`,
          hint: this.options.hint ?? `Fix the configuration of "${this.id}".`,
        },
      };
    }
  }

  private resolve(extraEnv?: Record<string, string>): ResolvedCommand {
    try {
      return resolveCommand(this.options.command, this.options.args ?? [], {
        env: { ...process.env, ...this.options.env, ...extraEnv },
        platform: this.options.platform,
      });
    } catch (e) {
      if (e instanceof CommandResolutionError) throw e;
      throw new CommandResolutionError(this.options.command, (e as Error).message);
    }
  }

  private async launch(
    command: ResolvedCommand,
    root: string,
    hooks: SessionHooks,
    cwd: string = root,
    overrides: StartSessionOptions['timeouts'] = {},
    extraEnv?: Record<string, string>,
  ): Promise<AcpSession> {
    let proc: AgentProcess;
    try {
      proc = await AgentProcess.spawn(command, {
        cwd,
        env: extraEnv ? { ...this.options.env, ...extraEnv } : this.options.env,
        platform: this.options.platform,
        onStderr: hooks.onStderr,
      });
    } catch (e) {
      throw unavailable('spawn_failed', { command: command.file, message: (e as Error).message });
    }
    return new AcpSession(proc, {
      ...this.timeouts,
      idleTimeoutMs: overrides.idleTimeoutMs ?? this.timeouts.idleTimeoutMs,
      hardTimeoutMs: overrides.hardTimeoutMs ?? this.timeouts.hardTimeoutMs,
      root,
      hooks,
      platform: this.options.platform,
    });
  }
}
