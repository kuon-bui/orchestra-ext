import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connectOrSpawn } from '../rpc/client.ts';
import type { CliIo } from './io.ts';

export const CANCEL_USAGE = `Usage: orchestra cancel <taskId> [options]

Cancel a running or paused task.

Options:
  --repo <path>   Git repository (default: cwd)
  -h, --help      Show this help
`;

export async function runCancel(argv: string[], io: CliIo): Promise<number> {
  let values: { repo?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    }));
  } catch (e) {
    io.stderr.write(`orchestra cancel: ${(e as Error).message}\n\n${CANCEL_USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(CANCEL_USAGE);
    return 0;
  }

  const taskId = positionals[0];
  if (!taskId) {
    io.stderr.write(`orchestra cancel: taskId is required\n\n${CANCEL_USAGE}`);
    return 2;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(values.repo ?? process.cwd()));
  } catch (e) {
    io.stderr.write(`orchestra cancel: ${(e as Error).message}\n`);
    return 1;
  }

  const client = await connectOrSpawn(repoPath, { clientName: 'cli-cancel' });
  try {
    await client.call('task.cancel', { taskId });
    io.stdout.write(`cancelled ${taskId}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`orchestra cancel: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}
