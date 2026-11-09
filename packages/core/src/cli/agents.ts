import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connectOrSpawn } from '../rpc/client.ts';
import type { CliIo } from './io.ts';

export const AGENTS_USAGE = `Usage: orchestra agents [options]

List configured agents and their health.

Options:
  --repo <path>   Git repository (default: cwd)
  --check <id>    Probe a specific agent and print its health
  -h, --help      Show this help
`;

function formatHhMm(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export async function runAgents(argv: string[], io: CliIo): Promise<number> {
  let values: { repo?: string; check?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        check: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }));
  } catch (e) {
    io.stderr.write(`orchestra agents: ${(e as Error).message}\n\n${AGENTS_USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(AGENTS_USAGE);
    return 0;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(values.repo ?? process.cwd()));
  } catch (e) {
    io.stderr.write(`orchestra agents: ${(e as Error).message}\n`);
    return 1;
  }

  const client = await connectOrSpawn(repoPath, { clientName: 'cli-agents' });
  try {
    if (values.check) {
      const health = await client.call('agents.check', { agentId: values.check });
      io.stdout.write(
        `${values.check}: ready=${health.ready} installed=${health.installed} auth=${String(health.authenticated)}${health.detail ? ` (${health.detail})` : ''}\n`,
      );
      return health.ready ? 0 : 1;
    }

    const agents = await client.call('agents.list', {});
    if (agents.length === 0) {
      io.stdout.write('No agents configured.\n');
      return 0;
    }
    for (const a of agents) {
      const roles = a.roles.join(',');
      const h = a.health;
      io.stdout.write(
        `${a.id.padEnd(16)} ${a.transport.padEnd(8)} roles=${roles.padEnd(24)} ready=${h.ready} installed=${h.installed}\n`,
      );
      if (a.models && a.models.length > 0) {
        for (const m of a.models) {
          const tier = m.tier ?? '—';
          const cooldown =
            m.cooldownUntil !== undefined ? `  cooldown until ${formatHhMm(m.cooldownUntil)}` : '';
          io.stdout.write(
            `  ${m.id.padEnd(30)} ${tier.padEnd(10)} ${m.provider.padEnd(12)}${cooldown}\n`,
          );
        }
      }
    }
    return 0;
  } catch (e) {
    io.stderr.write(`orchestra agents: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}
