import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runCli } from '../cli/cli.ts';
import type { CliIo } from '../cli/io.ts';
import { MCP_USAGE, runMcp } from './cli.ts';

function createMockIo(): { io: CliIo; getStdout: () => string; getStderr: () => string } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outStr = '';
  let errStr = '';
  stdout.on('data', (c) => (outStr += c.toString('utf8')));
  stderr.on('data', (c) => (errStr += c.toString('utf8')));

  return {
    io: { stdin, stdout, stderr },
    getStdout: () => outStr,
    getStderr: () => errStr,
  };
}

describe('runMcp CLI subcommand', () => {
  it('prints usage and returns 0 on --help', async () => {
    const { io, getStdout } = createMockIo();
    const code = await runMcp(['--help'], io);
    expect(code).toBe(0);
    expect(getStdout()).toContain(MCP_USAGE);
  });

  it('returns 2 on invalid arguments', async () => {
    const { io, getStderr } = createMockIo();
    const code = await runMcp(['--invalid-flag'], io);
    expect(code).toBe(2);
    expect(getStderr()).toContain('orchestra mcp');
  });

  it('returns 1 on nonexistent repository path', async () => {
    const { io, getStderr } = createMockIo();
    const code = await runMcp(['--repo', 'nonexistent-repo-path-12345'], io);
    expect(code).toBe(1);
    expect(getStderr()).toContain('orchestra mcp');
  });

  it('routes "mcp" command from runCli', async () => {
    const { io, getStdout } = createMockIo();
    const code = await runCli(['mcp', '--help'], io);
    expect(code).toBe(0);
    expect(getStdout()).toContain(MCP_USAGE);
  });

  it('lists mcp command in top-level CLI usage', async () => {
    const { io, getStdout } = createMockIo();
    const code = await runCli(['--help'], io);
    expect(code).toBe(0);
    expect(getStdout()).toContain('mcp');
  });
});
