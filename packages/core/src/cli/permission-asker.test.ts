import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AskRequest } from '../policy/permission-broker.ts';
import { createTerminalAsker } from './permission-asker.ts';

const request: AskRequest = {
  id: 'p1',
  runId: 'r1',
  taskId: 't1',
  tool: 'Write x',
  detail: { kind: 'edit' },
  options: [
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
};

function setup(isTTY: boolean) {
  const input = Object.assign(new PassThrough(), { isTTY });
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (c: Buffer) => written.push(c.toString()));
  return { input, ask: createTerminalAsker({ input, output }), written: () => written.join('') };
}

describe('terminal asker', () => {
  it('rejects without reading when stdin is not a terminal', async () => {
    const t = setup(false);
    expect(await t.ask(request, new AbortController().signal)).toBe('no');
    expect(t.written()).toContain('not a terminal');
  });

  it('allows with the first allow option on "a"', async () => {
    const t = setup(true);
    const answer = t.ask(request, new AbortController().signal);
    t.input.write('a\n');
    expect(await answer).toBe('always');
  });

  it.each(['r', '', 'yes', 'x'])('rejects on %j', async (line) => {
    const t = setup(true);
    const answer = t.ask(request, new AbortController().signal);
    t.input.write(`${line}\n`);
    expect(await answer).toBe('no');
  });

  it('rejects when the run is aborted while waiting', async () => {
    const t = setup(true);
    const controller = new AbortController();
    const answer = t.ask(request, controller.signal);
    controller.abort();
    expect(await answer).toBe('no');
  });

  it('answers deny when there is no reject option', async () => {
    const t = setup(false);
    const only = { ...request, options: [request.options[1]!] };
    expect(await t.ask(only, new AbortController().signal)).toBe('deny');
  });
});
