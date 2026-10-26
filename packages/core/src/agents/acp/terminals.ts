import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  CreateTerminalRequest,
  TerminalExitStatus,
  TerminalOutputResponse,
} from '@agentclientprotocol/sdk';
import type { AgentEvent } from '@orchestra/protocol';
import { ensureInside, PathOutsideRootError } from '../../util/path-guard.ts';
import { killOrphanedGroup, killTree } from '../../util/process-tree.ts';
import { CommandResolutionError, resolveCommand } from '../../util/which.ts';
import type { PolicyVerdict, TerminalRequest } from '../types.ts';

/** Used when `terminal/create` has no `outputByteLimit`, so a chatty command cannot exhaust memory. */
export const DEFAULT_OUTPUT_BYTE_LIMIT = 1024 * 1024;
// After 'exit', wait this long for the pipes to drain ('close'); a grandchild holding them open must
// not stall terminal/wait_for_exit forever.
const DRAIN_MS = 1000;

/** Keeps the last `limit` bytes of output, cutting at a UTF-8 character boundary. */
export class OutputBuffer {
  private text = '';
  private readonly limit: number;
  truncated = false;

  constructor(limit: number) {
    this.limit = Math.max(0, limit);
  }

  get output(): string {
    return this.text;
  }

  append(chunk: string): void {
    this.text += chunk;
    const bytes = Buffer.byteLength(this.text);
    if (bytes <= this.limit) return;
    const buf = Buffer.from(this.text);
    let start = bytes - this.limit;
    while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
    this.text = buf.subarray(start).toString('utf8');
    this.truncated = true;
  }
}

type Terminal = {
  child: ChildProcess;
  command: string;
  buffer: OutputBuffer;
  status?: TerminalExitStatus;
  exited: Promise<TerminalExitStatus>;
};

export type TerminalManagerOptions = {
  /** Real path of the worktree; every terminal cwd must be inside it. */
  root: string;
  onTerminal: (req: TerminalRequest) => PolicyVerdict | Promise<PolicyVerdict>;
  emit: (event: AgentEvent) => void;
  platform?: NodeJS.Platform;
};

/** Serves ACP `terminal/*` for one session: commands run without a shell, inside the worktree. */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private readonly options: TerminalManagerOptions;
  private nextId = 1;

  constructor(options: TerminalManagerOptions) {
    this.options = options;
  }

  async create(params: CreateTerminalRequest): Promise<{ terminalId: string }> {
    const { root, platform = process.platform } = this.options;
    let cwd: string;
    try {
      cwd = ensureInside(root, params.cwd ?? root, { allowRoot: true, platform });
    } catch (e) {
      if (e instanceof PathOutsideRootError) throw RequestError.invalidParams(undefined, e.message);
      throw e;
    }
    const args = params.args ?? [];
    const requestEnv: Record<string, string> = {};
    for (const v of params.env ?? []) requestEnv[v.name] = v.value;
    let verdict: PolicyVerdict;
    try {
      verdict = await this.options.onTerminal({ command: params.command, args, cwd, env: { ...requestEnv } });
    } catch {
      verdict = 'deny';
    }
    if (verdict !== 'allow') {
      throw RequestError.invalidRequest(undefined, `command denied by policy: ${params.command}`);
    }

    // Resolved with core's own PATH/PATHEXT: an agent-supplied PATH must not choose which binary an
    // approved command name runs. The request env only reaches the spawned process.
    const env: NodeJS.ProcessEnv = { ...process.env, ...requestEnv };
    let resolved;
    try {
      resolved = resolveCommand(params.command, args, { env: process.env, cwd, platform });
    } catch (e) {
      if (e instanceof CommandResolutionError) throw RequestError.invalidParams(undefined, e.message);
      throw e;
    }
    const child = spawn(resolved.file, resolved.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const command = [params.command, ...args].join(' ');
    const buffer = new OutputBuffer(params.outputByteLimit ?? DEFAULT_OUTPUT_BYTE_LIMIT);
    child.stdout?.setEncoding('utf8').on('data', (s: string) => buffer.append(s));
    child.stderr?.setEncoding('utf8').on('data', (s: string) => buffer.append(s));

    const terminal = { child, command, buffer } as Terminal;
    terminal.exited = new Promise((resolve) => {
      let drainTimer: NodeJS.Timeout | undefined;
      let finished = false;
      const finish = () => {
        if (drainTimer) clearTimeout(drainTimer);
        if (finished) return;
        finished = true;
        terminal.status ??= { exitCode: null, signal: null };
        this.options.emit({
          kind: 'terminal',
          command,
          output: buffer.output,
          ...(terminal.status.exitCode == null ? {} : { exitCode: terminal.status.exitCode }),
        });
        resolve(terminal.status);
      };
      child.on('exit', (exitCode, signal) => {
        terminal.status = { exitCode, signal };
        drainTimer = setTimeout(finish, DRAIN_MS);
      });
      child.on('close', finish);
      child.on('error', (e) => {
        buffer.append(`\n[orchestra: cannot run ${params.command}: ${e.message}]\n`);
        terminal.status ??= { exitCode: null, signal: null };
        finish();
      });
    });

    const terminalId = `term-${this.nextId++}`;
    this.terminals.set(terminalId, terminal);
    this.options.emit({ kind: 'terminal', command });
    return { terminalId };
  }

  output(terminalId: string): TerminalOutputResponse {
    const t = this.get(terminalId);
    return { output: t.buffer.output, truncated: t.buffer.truncated, exitStatus: t.status ?? null };
  }

  async waitForExit(terminalId: string): Promise<TerminalExitStatus> {
    const { exitCode, signal } = await this.get(terminalId).exited;
    return { exitCode, signal };
  }

  async kill(terminalId: string): Promise<void> {
    await this.stop(this.get(terminalId));
  }

  async release(terminalId: string): Promise<void> {
    const t = this.get(terminalId);
    this.terminals.delete(terminalId);
    await this.stop(t);
  }

  /** Kills every terminal process tree still running (session close). */
  async killAll(): Promise<void> {
    const all = [...this.terminals.values()];
    this.terminals.clear();
    await Promise.all(all.map((t) => this.stop(t)));
  }

  private async stop(t: Terminal): Promise<void> {
    const pid = t.child.pid;
    if (pid === undefined) return;
    if (t.status === undefined) {
      await killTree(pid, this.options.platform);
      await t.exited;
    }
    // A command that already exited may have left descendants behind (POSIX only, see helper).
    await killOrphanedGroup(pid, this.options.platform);
  }

  private get(terminalId: string): Terminal {
    const t = this.terminals.get(terminalId);
    if (!t) throw RequestError.invalidParams(undefined, `unknown terminal ${terminalId}`);
    return t;
  }
}
