import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connectOrSpawn } from '../rpc/client.ts';
import type { CliIo } from './io.ts';

export const STATUS_USAGE = `Usage: orchestra status [taskId] [options]

Show task status. Without taskId, lists recent tasks.

Options:
  --repo <path>   Git repository (default: cwd)
  -h, --help      Show this help
`;

export async function runStatus(argv: string[], io: CliIo): Promise<number> {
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
    io.stderr.write(`orchestra status: ${(e as Error).message}\n\n${STATUS_USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(STATUS_USAGE);
    return 0;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(values.repo ?? process.cwd()));
  } catch (e) {
    io.stderr.write(`orchestra status: ${(e as Error).message}\n`);
    return 1;
  }

  const client = await connectOrSpawn(repoPath, { clientName: 'cli-status' });
  try {
    const taskId = positionals[0];
    if (!taskId) {
      const { items } = await client.call('task.list', { limit: 20 });
      if (items.length === 0) {
        io.stdout.write('No tasks.\n');
        return 0;
      }
      for (const t of items) {
        io.stdout.write(`${t.id}  ${t.state.padEnd(22)}  ${t.title}\n`);
      }
      return 0;
    }

    const detail = await client.call('task.get', { taskId });
    const t = detail.task;
    io.stdout.write(`task ${t.id}\n`);
    io.stdout.write(`  title:   ${t.title}\n`);
    io.stdout.write(`  state:   ${t.state}\n`);
    io.stdout.write(`  mode:    ${t.mode}\n`);
    io.stdout.write(`  branch:  ${t.integrationBranch}\n`);
    if (detail.plans.length > 0) {
      const plan = detail.plans.at(-1)!;
      io.stdout.write(`  plan:    v${plan.version} (${plan.status})\n`);
    }
    for (const s of detail.subtasks) {
      io.stdout.write(`  subtask  ${s.key} [${s.state}] ${s.title}\n`);
    }
    return 0;
  } catch (e) {
    io.stderr.write(`orchestra status: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}
