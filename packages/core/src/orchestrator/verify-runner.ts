import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { OutputBuffer } from '../agents/acp/terminals.ts';
import { killOrphanedGroup, killTree } from '../util/process-tree.ts';
import { redactSecrets } from '../util/redact.ts';

/** The log file of one command stops growing here; the end of the output is still kept in memory. */
export const MAX_VERIFY_LOG_BYTES = 8 * 1024 * 1024;
/** How much of the end of the output is kept for the integrate_fix prompt (the prompt trims it further). */
export const VERIFY_TAIL_BYTES = 64 * 1024;
/** After `exit`, how long the pipes may stay open (a grandchild holding them must not stall the run). */
const DRAIN_MS = 1000;
/** Text held back while a private key block is open, so that the whole block is masked at once. */
const MAX_HELD_CHARS = 256 * 1024;
/** A line longer than this (output without newlines, `\r` progress bars) is written in pieces. */
export const MAX_LINE_CHARS = 64 * 1024;
/** Characters a secret token may contain; a forced cut avoids falling inside a run of them. */
const TOKEN_CHAR = /[A-Za-z0-9_\-+/=.~]/;

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;

export type VerifyCommandInput = {
  command: string;
  /** The integration worktree. */
  cwd: string;
  /** Combined stdout and stderr, redacted, go here (the directory is created). */
  logPath: string;
  timeoutMs: number;
  /** Aborted when the task leaves `integrating`: the command is killed. */
  signal: AbortSignal;
};

export type VerifyCommandResult = {
  command: string;
  /** Null when the command did not exit by itself (timeout, cancel, spawn failure, signal). */
  exitCode: number | null;
  ok: boolean;
  timedOut: boolean;
  cancelled: boolean;
  logPath: string;
  /** The end of the redacted output. */
  tail: string;
};

export type RunVerifyCommand = (input: VerifyCommandInput) => Promise<VerifyCommandResult>;

export type SpawnFn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type VerifyRunnerOptions = {
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
};

/**
 * The shell a verify command runs in. Verify commands are whole command lines (`npm run build && npm test`)
 * that the user put in the config or approved with the plan, so they are run as such, by an explicitly
 * chosen shell and never by `shell: true`. On Windows that is `%SystemRoot%\System32\cmd.exe /d /s /c "…"`
 * (what Node itself does for `shell: true`; `/d` skips AutoRun, `/s` keeps the line as written), never
 * `ComSpec`; elsewhere `/bin/sh -c`.
 */
export function shellFor(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    return {
      file: path.win32.join(root, 'System32', 'cmd.exe'),
      args: ['/d', '/s', '/c', `"${command}"`],
      verbatim: true,
    };
  }
  return { file: '/bin/sh', args: ['-c', command], verbatim: false };
}

/** Core's own environment without Orchestra's internal variables (data dir, mock-agent settings, tokens). */
export function verifyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^ORCHESTRA_/i.test(key)));
}

/**
 * Writes output to the log file with secrets redacted. Text is redacted a line at a time, and an open private
 * key block is held back until it ends (or grows too long), so that a secret is never split between two
 * redactions. A line longer than `MAX_LINE_CHARS` is cut where no token straddles the cut (when it can be
 * helped), so memory stays bounded. Stops writing at `MAX_VERIFY_LOG_BYTES` but keeps the redacted tail.
 */
export class RedactedLog {
  private readonly fd: number;
  private pending = '';
  private masking = false;
  private written = 0;
  private capped = false;
  readonly tail = new OutputBuffer(VERIFY_TAIL_BYTES);

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.fd = openSync(file, 'w', 0o600);
  }

  /** Text not written yet: about `MAX_LINE_CHARS` at most, `MAX_HELD_CHARS` inside a private key block. */
  get pendingChars(): number {
    return this.pending.length;
  }

  append(chunk: string): void {
    this.pending += chunk;
    this.flush(false);
  }

  close(trailer?: string): void {
    this.flush(true);
    if (trailer) this.emit(trailer);
    closeSync(this.fd);
  }

  private flush(final: boolean): void {
    for (;;) {
      if (this.masking) {
        const end = PEM_END.exec(this.pending);
        if (end) {
          this.pending = this.pending.slice(end.index + end[0].length);
          this.masking = false;
          continue;
        }
        // Keep enough to recognise an END marker that arrives split over two chunks.
        this.pending = this.pending.slice(-64);
        if (final) this.pending = '';
        return;
      }
      let cut = final ? this.pending.length : this.pending.lastIndexOf('\n') + 1;
      if (!final && this.pending.length - cut > MAX_LINE_CHARS) cut = forcedCut(this.pending);
      const open = openKeyBlock(this.pending, cut);
      if (open !== undefined && !final) {
        if (this.pending.length - open < MAX_HELD_CHARS) cut = open;
        else this.masking = true;
      }
      if (cut <= 0 && !this.masking) return;
      const text = this.pending.slice(0, this.masking ? this.pending.length : cut);
      this.pending = this.masking ? '' : this.pending.slice(cut);
      // An unterminated block is masked to the end of the text (redactSecrets), and what follows of it later
      // is dropped while `masking`.
      this.emit(redactSecrets(text));
      if (!this.masking) return;
    }
  }

  private emit(text: string): void {
    if (text === '') return;
    this.tail.append(text);
    if (this.capped) return;
    const bytes = Buffer.byteLength(text);
    if (this.written + bytes > MAX_VERIFY_LOG_BYTES) {
      this.capped = true;
      writeSync(this.fd, `\n[orchestra: log truncated at ${MAX_VERIFY_LOG_BYTES} bytes]\n`);
      return;
    }
    writeSync(this.fd, text);
    this.written += bytes;
  }
}

/**
 * Where to cut a long line: after its last non-token character, else shortly before its end. The last 64
 * characters always stay behind, so a key marker or token arriving in pieces is seen whole next time.
 */
function forcedCut(text: string): number {
  for (let i = text.length - 65; i >= Math.max(0, text.length - 4096); i--) {
    if (!TOKEN_CHAR.test(text[i] as string)) return i + 1;
  }
  return text.length - 512;
}

/** Start of the line holding the last private key block of `text[0, cut)` that has no END after it. */
function openKeyBlock(text: string, cut: number): number | undefined {
  let last: number | undefined;
  for (const match of text.slice(0, cut).matchAll(PEM_BEGIN)) last = match.index;
  if (last === undefined || PEM_END.test(text.slice(last))) return undefined;
  return text.lastIndexOf('\n', last) + 1;
}

/**
 * Runs one verify command in the integration worktree (spec section 8, step "Tích hợp"): combined output to
 * the log file, killed with its whole process tree on timeout or when `signal` aborts. Never rejects.
 */
export function createVerifyRunner(options: VerifyRunnerOptions = {}): RunVerifyCommand {
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? (nodeSpawn as SpawnFn);
  return (input) =>
    new Promise((resolve) => {
      const log = new RedactedLog(input.logPath);
      log.append(`$ ${input.command}\n`);
      const shell = shellFor(input.command, platform, options.env ?? process.env);
      let timedOut = false;
      let cancelled = false;
      let child: ChildProcess;
      try {
        child = spawn(shell.file, shell.args, {
          cwd: input.cwd,
          env: verifyEnv(options.env ?? process.env),
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: shell.verbatim,
          detached: platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        log.close(`\n[orchestra: cannot run the command: ${(error as Error).message}]\n`);
        resolve({ ...base(input, log), exitCode: null, ok: false, timedOut, cancelled });
        return;
      }
      child.stdout?.setEncoding('utf8').on('data', (s: string) => log.append(s));
      child.stderr?.setEncoding('utf8').on('data', (s: string) => log.append(s));

      let exitCode: number | null = null;
      let spawnError: Error | undefined;
      let finished = false;
      let drainTimer: NodeJS.Timeout | undefined;
      const stop = (why: 'timeout' | 'cancel') => {
        if (finished || child.exitCode !== null || child.signalCode !== null) return;
        if (why === 'timeout') timedOut = true;
        else cancelled = true;
        if (child.pid !== undefined) void killTree(child.pid, platform);
      };
      const timer = setTimeout(() => stop('timeout'), input.timeoutMs);
      const onAbort = () => stop('cancel');
      if (input.signal.aborted) onAbort();
      else input.signal.addEventListener('abort', onAbort, { once: true });

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        input.signal.removeEventListener('abort', onAbort);
        if (child.pid !== undefined) void killOrphanedGroup(child.pid, platform);
        const trailer = spawnError
          ? `\n[orchestra: cannot run the command: ${spawnError.message}]\n`
          : timedOut
            ? `\n[orchestra: timed out after ${input.timeoutMs} ms; process tree killed]\n`
            : cancelled
              ? '\n[orchestra: cancelled; process tree killed]\n'
              : `\n[orchestra: exit code ${exitCode}]\n`;
        log.close(trailer);
        const code = timedOut || cancelled ? null : exitCode;
        resolve({ ...base(input, log), exitCode: code, ok: code === 0, timedOut, cancelled });
      };
      child.on('exit', (code) => {
        exitCode = code;
        drainTimer = setTimeout(finish, DRAIN_MS);
      });
      child.on('close', finish);
      child.on('error', (error) => {
        spawnError = error;
        finish();
      });
    });
}

function base(
  input: VerifyCommandInput,
  log: RedactedLog,
): Pick<VerifyCommandResult, 'command' | 'logPath' | 'tail'> {
  return { command: input.command, logPath: input.logPath, tail: log.tail.output };
}
