import os from 'node:os';
import path from 'node:path';
import type { AgentCapabilities, HealthStatus } from '@orchestra/protocol';
import { resolveCommand } from '../../util/which.ts';
import type { ResolvedCommand } from '../../util/which.ts';
import { AgentProcess } from '../acp/agent-process.ts';
import { unavailable } from '../acp/acp-session.ts';
import type { AgentAdapter, SessionHooks, StartSessionOptions } from '../types.ts';
import { HeadlessNoAnswerError, HeadlessSession, buildInvocation } from './headless-session.ts';
import type { HeadlessOutput } from './output-parser.ts';

export { HeadlessNoAnswerError, buildInvocation };

export type HeadlessAdapterOptions = {
  id: string;
  /** Executable name (resolved on PATH, PATHEXT on Windows) or absolute path. */
  command: string;
  /** May hold `{prompt}` / `{promptFile}`; without either the prompt is written to stdin. */
  args?: string[];
  /** Merged over `process.env` for the CLI process. */
  env?: Record<string, string>;
  output: HeadlessOutput;
  /** Dotted path of the answer string in the JSON output. Default `result`. */
  answerPath?: string;
  /** When set, the health check runs the command with these args (it never sends a prompt). */
  healthArgs?: string[];
  /** No stdout/stderr byte for this long during a prompt → timeout. Wins over the run's `timeouts`. */
  idleTimeoutMs?: number;
  /** Whole-prompt limit. Wins over the run's `timeouts`. */
  hardTimeoutMs?: number;
  healthTimeoutMs?: number;
  /** Cap on the stdout characters buffered per prompt. Default 16 MiB. */
  maxOutputChars?: number;
  platform?: NodeJS.Platform;
};

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_HARD_TIMEOUT_MS = 1_800_000;
// The registry passes its own HEALTH_TIMEOUT_MS; it is not imported here (registry.ts imports this module).
const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const HEALTH_STDOUT_CHARS = 16 * 1024;

/**
 * `AgentAdapter` for a CLI with no ACP support, used as a reviewer: no process lives between prompts, each
 * `prompt()` runs the CLI once (see `HeadlessSession`).
 */
export class HeadlessAdapter implements AgentAdapter {
  readonly id: string;
  readonly capabilities: AgentCapabilities = {
    loadSession: false,
    permissions: false,
    usage: false,
    streaming: false,
  };
  private readonly options: HeadlessAdapterOptions;

  constructor(options: HeadlessAdapterOptions) {
    this.id = options.id;
    this.options = options;
  }

  /** Installed = the command resolves. With `healthArgs`, ready = they exit 0. Never sends a prompt. */
  async healthCheck(): Promise<HealthStatus> {
    const { options } = this;
    let command: ResolvedCommand;
    try {
      command = resolveCommand(options.command, options.healthArgs ?? [], { platform: options.platform });
    } catch (e) {
      return {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: (e as Error).message,
        hint: `Install the CLI or fix agents.${this.id}.command`,
      };
    }
    if (options.healthArgs === undefined) return { ready: true, installed: true, authenticated: 'unknown' };

    const timeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    let proc: AgentProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      proc = await AgentProcess.spawn(command, {
        cwd: os.tmpdir(),
        env: options.env,
        platform: options.platform,
      });
      let stdout = '';
      proc.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length < HEALTH_STDOUT_CHARS) stdout += chunk;
      });
      proc.child.stdin?.end();
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const outcome = await Promise.race([proc.ended, timedOut]);
      if (outcome === 'timeout') {
        return {
          ready: false,
          installed: true,
          authenticated: 'unknown',
          detail: `health check timed out after ${timeoutMs} ms`,
        };
      }
      if (outcome.exitCode === 0) {
        const version = stdout
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l !== '');
        return { ready: true, installed: true, authenticated: 'unknown', ...(version ? { version } : {}) };
      }
      const lastStderr = proc.stderrTail().at(-1);
      return {
        ready: false,
        installed: true,
        authenticated: 'unknown',
        detail:
          lastStderr ??
          (outcome.signal === null ? `exit code ${outcome.exitCode}` : `signal ${outcome.signal}`),
      };
    } catch (e) {
      return { ready: false, installed: true, authenticated: 'unknown', detail: (e as Error).message };
    } finally {
      clearTimeout(timer);
      await proc?.kill();
    }
  }

  /** Spawns nothing: the CLI is started by each `prompt()`. Fails early when the command is missing. */
  async startSession(opts: StartSessionOptions, hooks: SessionHooks): Promise<HeadlessSession> {
    if (!path.isAbsolute(opts.cwd)) throw new TypeError(`session cwd must be absolute: ${opts.cwd}`);
    const { options } = this;
    try {
      resolveCommand(options.command, [], { platform: options.platform });
    } catch (e) {
      throw unavailable('command_not_found', { command: options.command, message: (e as Error).message });
    }
    return new HeadlessSession(
      {
        command: options.command,
        args: options.args ?? [],
        env: options.env,
        output: options.output,
        answerPath: options.answerPath ?? 'result',
        cwd: opts.cwd,
        idleTimeoutMs: options.idleTimeoutMs ?? opts.timeouts?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        hardTimeoutMs: options.hardTimeoutMs ?? opts.timeouts?.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS,
        maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
        platform: options.platform,
      },
      hooks,
    );
  }
}
