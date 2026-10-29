import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { PermissionOption } from '@orchestra/protocol';
import { createKeyedMutex } from '../util/mutex.ts';
import { singleLine } from './render.ts';

export type PromptIo = {
  input: Readable & { isTTY?: boolean };
  output: Writable;
};

/** One stdin ask at a time — parallel `permission.requested` must not share readline. */
const stdinAskMutex = createKeyedMutex();

/** Read one line from stdin; empty string when not a TTY or on abort. */
export async function promptLine(
  io: PromptIo,
  question: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return '';
  if (!io.input.isTTY) {
    io.output.write(question);
    io.output.write('(stdin is not a terminal: using default)\n');
    return '';
  }
  const rl = createInterface({ input: io.input, output: io.output });
  try {
    return await new Promise<string>((resolve, fail) => {
      if (signal) {
        signal.addEventListener('abort', () => fail(signal.reason ?? new Error('aborted')), { once: true });
      }
      rl.question(question, resolve);
    });
  } catch {
    return '';
  } finally {
    rl.close();
  }
}

const firstOfKind = (options: PermissionOption[], prefix: 'allow' | 'reject'): PermissionOption | undefined =>
  options.find((o) => o.kind.startsWith(prefix));

/**
 * Interactive permission answer for RPC `permission.respond`.
 * `a` = first allow option; anything else (including empty / non-TTY) = reject.
 * Concurrent calls are serialized on stdin.
 */
export async function askPermissionOption(
  io: PromptIo,
  request: { tool: string; detail: unknown; options: PermissionOption[] },
  signal?: AbortSignal,
): Promise<string> {
  return stdinAskMutex.run('stdin', async () => {
    const rejectId = (): string => firstOfKind(request.options, 'reject')?.optionId ?? 'deny';
    const detail = singleLine(JSON.stringify(request.detail ?? null), 500);
    io.output.write(`permission requested: ${singleLine(request.tool)} ${detail}\n`);
    if (!io.input.isTTY) {
      io.output.write('  stdin is not a terminal: rejected\n');
      return rejectId();
    }
    const allow = firstOfKind(request.options, 'allow');
    if (!allow) return rejectId();
    const answer = await promptLine(
      io,
      `  [a] allow (${singleLine(allow.name, 60)})  [r] reject (default): `,
      signal,
    );
    return answer.trim().toLowerCase() === 'a' ? allow.optionId : rejectId();
  });
}
