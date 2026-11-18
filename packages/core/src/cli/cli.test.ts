import { describe, expect, it } from 'vitest';
import { EMBEDDED_ADAPTERS, runAdapter } from './adapter.ts';
import { runCli } from './cli.ts';
import type { CliIo } from './io.ts';

function memoryIo(): CliIo & { out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    out: () => out,
    err: () => err,
  } as unknown as CliIo & { out: () => string; err: () => string };
}

describe('hidden adapter command', () => {
  it('is not listed in help', async () => {
    const io = memoryIo();
    expect(await runCli(['help'], io)).toBe(0);
    expect(io.out()).not.toMatch(/adapter/);
  });

  it('is wired in the CLI: an unknown adapter is a usage error, not an unknown command', async () => {
    const io = memoryIo();
    expect(await runCli(['adapter', 'no-such-adapter'], io)).toBe(2);
    expect(io.err()).toMatch(/unknown adapter "no-such-adapter"/);
    expect(io.err()).not.toMatch(/unknown command/);
  });

  it('embeds claude-agent-acp and runs the named adapter entry', async () => {
    expect(Object.keys(EMBEDDED_ADAPTERS)).toEqual(['claude-agent-acp']);
    const started: string[] = [];
    const io = memoryIo();
    const code = await runAdapter(['claude-agent-acp'], io, {
      'claude-agent-acp': async () => {
        started.push('claude');
      },
    });
    expect(code).toBe(0);
    expect(started).toEqual(['claude']);
  });

  it('requires an adapter name', async () => {
    const io = memoryIo();
    expect(await runAdapter([], io)).toBe(2);
    expect(io.err()).toMatch(/usage/i);
  });
});
