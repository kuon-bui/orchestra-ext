import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { PermissionOption } from '@orchestra/protocol';
import type { Asker } from '../policy/permission-broker.ts';
import { singleLine } from './render-event.ts';

export type TerminalAskerOptions = {
  input: Readable & { isTTY?: boolean };
  output: Writable;
};

const firstOfKind = (options: PermissionOption[], prefix: 'allow' | 'reject'): PermissionOption | undefined =>
  options.find((o) => o.kind.startsWith(prefix));

/**
 * Asks on the terminal: `a` picks the first allow option, anything else (including an empty line)
 * rejects. Without a TTY nobody can answer, so the request is rejected; nothing is ever auto-allowed.
 */
export function createTerminalAsker({ input, output }: TerminalAskerOptions): Asker {
  return async (request, signal) => {
    const rejectId = (): string => firstOfKind(request.options, 'reject')?.optionId ?? 'deny';
    const detail = singleLine(JSON.stringify(request.detail ?? null), 500);
    output.write(`permission requested: ${singleLine(request.tool)} ${detail}\n`);
    if (!input.isTTY) {
      output.write('  stdin is not a terminal: rejected\n');
      return rejectId();
    }
    const allow = firstOfKind(request.options, 'allow');
    if (!allow) return rejectId();

    const rl = createInterface({ input, output });
    try {
      const answer = await new Promise<string>((resolve, fail) => {
        signal.addEventListener('abort', () => fail(signal.reason), { once: true });
        rl.question(`  [a] allow (${singleLine(allow.name, 60)})  [r] reject (default): `, resolve);
      });
      return answer.trim().toLowerCase() === 'a' ? allow.optionId : rejectId();
    } catch {
      return rejectId();
    } finally {
      rl.close();
    }
  };
}
