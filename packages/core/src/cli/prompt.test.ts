import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { PermissionOption } from '@orchestra/protocol';
import { askPermissionOption, promptLine } from './prompt.ts';

const options: PermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

function ttyIo() {
  const input = Object.assign(new PassThrough(), { isTTY: true as boolean });
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c: Buffer | string) => chunks.push(String(c)));
  return { input, output, text: () => chunks.join('') };
}

describe('promptLine', () => {
  it('returns empty string immediately if signal is already aborted', async () => {
    const io = ttyIo();
    const controller = new AbortController();
    controller.abort();

    const res = await promptLine(io, 'question?', controller.signal);
    expect(res).toBe('');
    expect(io.text()).toBe('');
  });
});

describe('askPermissionOption stdin queue', () => {
  it('serializes parallel asks so answers map 1:1', async () => {
    const io = ttyIo();
    const a = askPermissionOption(io, { tool: 'Write a', detail: {}, options });
    const b = askPermissionOption(io, { tool: 'Write b', detail: {}, options });

    // First prompt must appear before second; feed answers in order.
    await new Promise<void>((r) => setImmediate(r));
    expect(io.text()).toContain('Write a');
    expect(io.text()).not.toContain('Write b');
    io.input.write('a\n');

    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(io.text()).toContain('Write b');
    io.input.write('r\n');

    await expect(a).resolves.toBe('allow-once');
    await expect(b).resolves.toBe('deny');
  });
});
