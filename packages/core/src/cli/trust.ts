import path from 'node:path';
import { parseArgs } from 'node:util';
import { listRepoAgentTrust, trustRepoAgent } from '../config/trust.ts';
import type { CliIo } from './io.ts';

export const TRUST_USAGE = `Usage: orchestra trust --repo <path> [options]

Approve or list trusted repo agents.

Options:
  --repo <path>      Path to the repository (required)
  --agent <id>       Approve trust for a specific agent
  --list             List trust status of repo agents without approving
  --check            Check trust status of repo agents; exit code 0 if all trusted, 1 if untrusted
  --home <dir>       Custom orchestra home directory (optional)
  -h, --help         Show this help message

If neither --agent, --list, nor --check is specified, approves all repo agents requiring trust.
Exit code: 0 on success, 1 on trust failure or error, 2 on usage error.
`;

export async function runTrust(argv: string[], io: CliIo): Promise<number> {
  let values: {
    repo?: string;
    agent?: string;
    list?: boolean;
    check?: boolean;
    home?: string;
    help?: boolean;
  };

  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        agent: { type: 'string' },
        list: { type: 'boolean' },
        check: { type: 'boolean' },
        home: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    io.stderr.write(`orchestra trust: ${(err as Error).message}\n\n${TRUST_USAGE}`);
    return 2;
  }

  if (values.help) {
    io.stdout.write(TRUST_USAGE);
    return 0;
  }

  if (!values.repo) {
    io.stderr.write(`orchestra trust: --repo is required\n\n${TRUST_USAGE}`);
    return 2;
  }

  const repoPath = path.resolve(values.repo);
  const homeDir = values.home ? path.resolve(values.home) : undefined;

  if (values.list || values.check) {
    let listRes;
    try {
      listRes = listRepoAgentTrust({ repoPath, homeDir });
    } catch (err) {
      io.stderr.write(`orchestra trust: ${(err as Error).message}\n`);
      return 1;
    }
    const { agents } = listRes;
    if (agents.length === 0) {
      io.stdout.write('No repo agents require trust.\n');
      return 0;
    }

    for (const a of agents) {
      io.stdout.write(`  ${a.agentId}: ${a.status}\n`);
    }

    if (values.check) {
      const hasUntrusted = agents.some((a) => a.status === 'untrusted');
      return hasUntrusted ? 1 : 0;
    }

    return 0;
  }

  try {
    const res = trustRepoAgent({
      repoPath,
      agentId: values.agent,
      homeDir,
    });

    if (values.agent) {
      io.stdout.write(`Approved trust for agent "${values.agent}" in repo ${repoPath}\n`);
    } else {
      if (res.approved.length === 0) {
        io.stdout.write('No repo agents require trust.\n');
      } else {
        io.stdout.write(`Approved trust for agents in repo ${repoPath}: ${res.approved.join(', ')}\n`);
      }
    }

    return 0;
  } catch (err) {
    io.stderr.write(`orchestra trust: ${(err as Error).message}\n`);
    return 1;
  }
}
