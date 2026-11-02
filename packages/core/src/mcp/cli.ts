import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CliIo } from '../cli/io.ts';
import { createOrchestraMcpServer } from './server.ts';

export const MCP_USAGE = `Usage: orchestra mcp [options]

Start the stdio Model Context Protocol (MCP) server for AI chat assistants.

Options:
  --repo <path>   Git repository (default: cwd)
  -h, --help      Show this help
`;

export async function runMcp(argv: string[], io: CliIo): Promise<number> {
  let values: { repo?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }));
  } catch (e) {
    io.stderr.write(`orchestra mcp: ${(e as Error).message}\n\n${MCP_USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(MCP_USAGE);
    return 0;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(values.repo ?? process.cwd()));
  } catch (e) {
    io.stderr.write(`orchestra mcp: ${(e as Error).message}\n`);
    return 1;
  }

  const server = await createOrchestraMcpServer({ repoPath });
  const transport = new StdioServerTransport(io.stdin, io.stdout);

  let resolveClose: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  transport.onclose = () => {
    resolveClose();
  };

  const handleSignal = () => {
    void server.close().finally(() => resolveClose());
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    await server.connect(transport);
    await closedPromise;
    return 0;
  } catch (err) {
    io.stderr.write(`orchestra mcp: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    await server.close().catch(() => {});
  }
}
