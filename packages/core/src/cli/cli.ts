import { CORE_VERSION, PROTOCOL_VERSION } from '../index.ts';
import { runServe } from '../rpc/serve.ts';
import type { CliIo } from './io.ts';
import { runOnce } from './run-once.ts';
import { runTrust } from './trust.ts';

const USAGE = `Usage: orchestra <command> [options]

Commands:
  run-once   Run one agent turn in a fresh worktree and commit the result
  serve      Start the background core server for a repository
  trust      Approve or list trusted repo agents
  version    Print the core and protocol versions

Run "orchestra <command> --help" for details.
`;

/** Returns the process exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'run-once':
      return runOnce(rest, io);
    case 'serve':
      return runServe(rest, io);
    case 'trust':
      return runTrust(rest, io);
    case 'version':
      io.stdout.write(`${JSON.stringify({ core: CORE_VERSION, protocol: PROTOCOL_VERSION })}\n`);
      return 0;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      io.stdout.write(USAGE);
      return 0;
    default:
      io.stderr.write(`orchestra: unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}
