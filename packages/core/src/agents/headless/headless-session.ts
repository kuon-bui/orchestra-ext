import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, PromptInput } from '@orchestra/protocol';
import { newId } from '../../util/ids.ts';
import { resolveCommand } from '../../util/which.ts';
import { AgentProcess } from '../acp/agent-process.ts';
import type { ExitInfo } from '../acp/agent-process.ts';
import { AgentCrashedError, RunTimeoutError } from '../errors.ts';
import type { RunTimeoutKind } from '../errors.ts';
import type { AgentSession, SessionHooks } from '../types.ts';
import { OutputCollector } from './output-parser.ts';
import type { HeadlessOutput } from './output-parser.ts';

export type HeadlessSessionConfig = {
  command: string;
  args: string[];
  env?: Record<string, string>;
  output: HeadlessOutput;
  answerPath: string;
  cwd: string;
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  /** Cap on the characters of stdout buffered per turn. */
  maxOutputChars: number;
  platform?: NodeJS.Platform;
};

const PROMPT_PLACEHOLDER = '{prompt}';
const PROMPT_FILE_PLACEHOLDER = '{promptFile}';

/** True when some argument contains `{promptFile}`. */
export function usesPromptFile(args: readonly string[]): boolean {
  return args.some((a) => a.includes(PROMPT_FILE_PLACEHOLDER));
}

/**
 * Substitutes `{prompt}` and `{promptFile}` in `args` (anywhere inside an argument, in one pass, so text in the
 * prompt is never expanded again). Without either placeholder the prompt goes to stdin instead.
 */
export function buildInvocation(
  args: string[],
  prompt: string,
  promptFile?: string,
): { args: string[]; stdin?: string } {
  let used = false;
  const out = args.map((arg) =>
    arg.replace(/\{prompt\}|\{promptFile\}/g, (placeholder) => {
      used = true;
      if (placeholder === PROMPT_PLACEHOLDER) return prompt;
      if (promptFile === undefined) throw new Error('{promptFile} needs a prompt file');
      return promptFile;
    }),
  );
  return used ? { args: out } : { args: out, stdin: prompt };
}

/** The last non-empty stderr line, for the reason a user reads (spec 4.2); undefined when there is none. */
function lastLine(stderrTail: readonly string[]): string | undefined {
  return stderrTail.map((l) => l.trim()).findLast((l) => l !== '');
}

const withLastLine = (message: string, stderrTail: readonly string[]): string => {
  const last = lastLine(stderrTail);
  return last === undefined ? message : `${message}: ${last}`;
};

/**
 * The CLI exited non-zero (some CLIs do so on warnings, even with an answer on stdout). An
 * `AgentCrashedError` whose message also carries the last stderr line.
 */
export class HeadlessExitError extends AgentCrashedError {
  constructor(exitCode: number | null, signal: string | null, stderrTail: string[]) {
    super(exitCode, signal, stderrTail);
    this.message = withLastLine(this.message, stderrTail);
  }
}

/**
 * The CLI exited 0 but its output holds no answer (`json`/`stream-json`). A run failure with a readable reason:
 * what was expected (`output`, `answerPath`) and the last stderr line.
 */
export class HeadlessNoAnswerError extends Error {
  /** Last stderr lines, oldest first. */
  readonly stderrTail: string[];

  constructor(output: HeadlessOutput, answerPath: string, stderrTail: string[]) {
    super(
      withLastLine(
        `headless agent gave no answer (exit code 0, output ${output}, answerPath '${answerPath}')`,
        stderrTail,
      ),
    );
    this.name = 'HeadlessNoAnswerError';
    this.stderrTail = stderrTail;
  }
}

type Stop =
  | { kind: 'timeout'; timeout: RunTimeoutKind; ms: number }
  | { kind: 'cancelled' }
  | { kind: 'overflow' };

type TurnResult =
  | { kind: 'exit'; info: ExitInfo; answer: string | undefined; stderrTail: string[] }
  | Stop;

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // A transcript hook failing must not break the session.
  }
}

/**
 * A headless CLI as an `AgentSession`: every `prompt()` spawns the CLI once, waits for it to end and yields the
 * answer. The CLI keeps no conversation, so a follow-up prompt re-sends the first prompt and the previous answer.
 */
export class HeadlessSession implements AgentSession {
  readonly sessionId = newId();
  readonly model = undefined;
  private currentPid = 0;
  private proc: AgentProcess | undefined;
  private turn: AbortController | undefined;
  private closing: Promise<void> | undefined;
  /** The turn in progress (setup, process and cleanup), so `close()` can wait for it. */
  private running: Promise<unknown> | undefined;
  private firstPrompt: string | undefined;
  private lastAnswer: string | undefined;
  private readonly config: HeadlessSessionConfig;
  private readonly hooks: SessionHooks;

  constructor(config: HeadlessSessionConfig, hooks: SessionHooks) {
    this.config = config;
    this.hooks = hooks;
  }

  get pid(): number {
    return this.currentPid;
  }

  async *prompt(input: PromptInput, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    if (this.turn) throw new Error('a prompt is already running in this session');
    if (this.closing) throw new Error('session is closed');
    const text = this.compose(input.text);
    // Only this turn's own answer may be the "previous answer" of the next one.
    this.lastAnswer = undefined;
    const ctl = new AbortController();
    this.turn = ctl;
    const onAbort = () => ctl.abort();
    if (signal.aborted) ctl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    let result: TurnResult;
    try {
      const turn = this.runTurn(text, ctl.signal);
      this.running = turn;
      result = await turn;
    } catch (e) {
      // Spawn or setup failed: end the turn like the other failures, then report why.
      yield { kind: 'done', stopReason: 'error', finalText: '' };
      throw e;
    } finally {
      this.running = undefined;
      signal.removeEventListener('abort', onAbort);
      this.turn = undefined;
    }

    switch (result.kind) {
      case 'cancelled':
        yield { kind: 'done', stopReason: 'cancelled', finalText: '' };
        return;
      case 'timeout':
        yield { kind: 'done', stopReason: 'error', finalText: '' };
        throw new RunTimeoutError(result.timeout, result.ms, true);
      case 'overflow':
        yield { kind: 'done', stopReason: 'error', finalText: '' };
        throw new Error(
          `agent output exceeded the limit of ${this.config.maxOutputChars} characters; the process was killed`,
        );
      case 'exit': {
        const { info, answer } = result;
        if (info.exitCode !== 0) {
          yield { kind: 'done', stopReason: 'error', finalText: answer ?? '' };
          throw new HeadlessExitError(info.exitCode, info.signal, result.stderrTail);
        }
        if (this.config.output !== 'text' && answer === undefined) {
          yield { kind: 'done', stopReason: 'error', finalText: '' };
          throw new HeadlessNoAnswerError(this.config.output, this.config.answerPath, result.stderrTail);
        }
        if (answer !== undefined) {
          this.lastAnswer = answer;
          yield { kind: 'message', channel: 'answer', text: answer };
        }
        yield { kind: 'done', stopReason: 'end_turn', finalText: answer ?? '' };
        return;
      }
    }
  }

  async cancel(): Promise<void> {
    this.turn?.abort();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.turn?.abort();
      // The turn kills its own process (also one that is still being spawned); wait for that.
      await this.running?.catch(() => {});
      await this.proc?.kill();
    })();
    return this.closing;
  }

  /**
   * The text to send: the first prompt of the session as is; every later one behind the first prompt and the
   * previous answer (`(no answer)` when that turn gave none), so the instructions of the first prompt are never lost.
   */
  private compose(text: string): string {
    if (this.firstPrompt === undefined) {
      this.firstPrompt = text;
      return text;
    }
    const previous = this.lastAnswer === undefined || this.lastAnswer === '' ? '(no answer)' : this.lastAnswer;
    return `${this.firstPrompt}\n\n--- Your previous answer ---\n${previous}\n--- End of previous answer ---\n\n${text}`;
  }

  private async runTurn(text: string, signal: AbortSignal): Promise<TurnResult> {
    const { config, hooks } = this;
    let promptDir: string | undefined;
    let proc: AgentProcess | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;
    let finished = false;
    let onAbort: (() => void) | undefined;
    try {
      let stopTurn: (stop: Stop) => void = () => {};
      const stopped = new Promise<Stop>((resolve) => {
        stopTurn = resolve;
      });
      onAbort = () => stopTurn({ kind: 'cancelled' });
      if (signal.aborted) return { kind: 'cancelled' };
      signal.addEventListener('abort', onAbort, { once: true });

      let promptFile: string | undefined;
      if (usesPromptFile(config.args)) {
        promptDir = await mkdtemp(path.join(os.tmpdir(), 'orchestra-prompt-'));
        promptFile = path.join(promptDir, 'prompt.txt');
        await writeFile(promptFile, text, 'utf8');
      }
      // Cancel, close or abort that arrived during the setup awaits: do not start the CLI at all.
      if (signal.aborted) return { kind: 'cancelled' };
      const invocation = buildInvocation(config.args, text, promptFile);
      const command = resolveCommand(config.command, invocation.args, { platform: config.platform });
      proc = await AgentProcess.spawn(command, {
        cwd: config.cwd,
        env: config.env,
        platform: config.platform,
        onStderr: (line) => safely(() => hooks.onStderr?.(line)),
      });
      this.proc = proc;
      this.currentPid = proc.pid;
      safely(() => hooks.onProcess?.(proc!.pid));

      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => stopTurn({ kind: 'timeout', timeout: 'idle', ms: config.idleTimeoutMs }),
          config.idleTimeoutMs,
        );
      };
      armIdle();
      hardTimer = setTimeout(
        () => stopTurn({ kind: 'timeout', timeout: 'hard', ms: config.hardTimeoutMs }),
        config.hardTimeoutMs,
      );

      const collector = new OutputCollector(config.output, config.answerPath);
      let total = 0;
      let partialLine = '';
      const forwardLines = (chunk: string) => {
        const lines = (partialLine + chunk).split('\n');
        partialLine = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.replace(/\r$/, '');
          if (line !== '') safely(() => hooks.onUnmappedUpdate?.({ kind: 'headless_stdout', line }));
        }
      };
      const { stdout, stderr, stdin } = proc.child;
      stdout?.setEncoding('utf8');
      stdout?.on('data', (chunk: string) => {
        if (finished) return;
        armIdle();
        total += chunk.length;
        if (total > config.maxOutputChars) {
          finished = true;
          stopTurn({ kind: 'overflow' });
          return;
        }
        collector.push(chunk);
        forwardLines(chunk);
      });
      stderr?.on('data', () => {
        if (!finished) armIdle();
      });
      stdin?.end(invocation.stdin);

      const outcome = await Promise.race([
        proc.ended.then((info) => ({ kind: 'exit', info }) as const),
        stopped,
      ]);
      finished = true;
      // On a stop the tree is killed; after an exit this only reaps what the CLI left in its process group.
      await proc.kill();
      stdout?.destroy();
      stderr?.destroy();
      if (outcome.kind !== 'exit') return outcome;
      if (partialLine !== '') {
        const line = partialLine.replace(/\r$/, '');
        safely(() => hooks.onUnmappedUpdate?.({ kind: 'headless_stdout', line }));
      }
      return { kind: 'exit', info: outcome.info, answer: collector.end().answer, stderrTail: proc.stderrTail() };
    } finally {
      finished = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (proc?.alive) await proc.kill();
      if (promptDir !== undefined) {
        await rm(promptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
    }
  }
}
