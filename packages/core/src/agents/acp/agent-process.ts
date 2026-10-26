import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { killOrphanedGroup, killTree } from '../../util/process-tree.ts';
import type { ResolvedCommand } from '../../util/which.ts';

export type ExitInfo = { exitCode: number | null; signal: string | null };

const STDERR_TAIL_LINES = 50;
// After 'exit', how long to wait for stdio to drain ('close') before treating the process as gone;
// a grandchild that inherited the pipes must not keep the session hanging.
const DRAIN_MS = 1000;

export type AgentProcessOptions = {
  cwd: string;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  onStderr?: (line: string) => void;
};

/** One spawned agent: stdio pipes, a stderr tail, exit tracking and tree kill. */
export class AgentProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  /** Set as soon as the process has exited. */
  exitInfo: ExitInfo | undefined;
  /** Resolves once the process has exited and its pipes have drained (or `DRAIN_MS` later). */
  readonly ended: Promise<ExitInfo>;
  private readonly tail: string[] = [];
  private readonly platform: NodeJS.Platform;

  private constructor(child: ChildProcess, pid: number, options: AgentProcessOptions) {
    this.child = child;
    this.pid = pid;
    this.platform = options.platform ?? process.platform;
    // EPIPE when the agent dies while we write; the ACP connection reports the failure instead.
    child.stdin?.on('error', () => {});
    child.on('error', () => {});
    this.captureStderr(options.onStderr);
    this.ended = new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        resolve(this.exitInfo ?? { exitCode: null, signal: null });
      };
      child.on('exit', (exitCode, signal) => {
        this.exitInfo = { exitCode, signal };
        timer = setTimeout(done, DRAIN_MS);
      });
      child.on('close', done);
    });
  }

  /** Spawns without a shell and waits until the OS has started it; throws the spawn error otherwise. */
  static async spawn(command: ResolvedCommand, options: AgentProcessOptions): Promise<AgentProcess> {
    const platform = options.platform ?? process.platform;
    const child = spawn(command.file, command.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // POSIX: lead a process group so killTree can take the descendants too.
      detached: platform !== 'win32',
    });
    await once(child, 'spawn');
    return new AgentProcess(child, child.pid as number, options);
  }

  get alive(): boolean {
    return this.exitInfo === undefined;
  }

  stdinWeb(): WritableStream<Uint8Array> {
    return Writable.toWeb(this.child.stdin!) as WritableStream<Uint8Array>;
  }

  stdoutWeb(): ReadableStream<Uint8Array> {
    return Readable.toWeb(this.child.stdout!) as ReadableStream<Uint8Array>;
  }

  /** Last stderr lines, oldest first. */
  stderrTail(): string[] {
    return [...this.tail];
  }

  /**
   * Kills the whole tree and waits until the agent is gone. If the agent already exited, its
   * leftover descendants are still killed on POSIX (process group); see `killOrphanedGroup`.
   */
  async kill(): Promise<ExitInfo> {
    if (this.alive) await killTree(this.pid, this.platform);
    const info = await this.ended;
    await killOrphanedGroup(this.pid, this.platform);
    return info;
  }

  private captureStderr(onStderr: ((line: string) => void) | undefined): void {
    const stderr = this.child.stderr;
    if (!stderr) return;
    let partial = '';
    const emit = (line: string) => {
      const trimmed = line.replace(/\r$/, '');
      if (trimmed === '') return;
      this.tail.push(trimmed);
      if (this.tail.length > STDERR_TAIL_LINES) this.tail.shift();
      try {
        onStderr?.(trimmed);
      } catch {
        // A transcript hook failing must not break the session.
      }
    };
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      lines.forEach(emit);
    });
    stderr.on('end', () => {
      emit(partial);
      partial = '';
    });
  }
}
