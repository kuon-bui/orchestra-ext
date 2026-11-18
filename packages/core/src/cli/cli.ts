import { CORE_VERSION, PROTOCOL_VERSION } from '../index.ts';
import { runMcp } from '../mcp/cli.ts';
import { runServe } from '../rpc/serve.ts';
import { runAdapter } from './adapter.ts';
import { runAgents } from './agents.ts';
import { runCancel } from './cancel.ts';
import { runDecide } from './decide.ts';
import type { CliIo } from './io.ts';
import { runRun } from './run.ts';
import { runOnce } from './run-once.ts';
import { runStatus } from './status.ts';
import { runTrust } from './trust.ts';

const USAGE = `Usage: orchestra <command> [options]

Commands:
  run        Create a task and follow it to completion
  status     Show task status or list recent tasks
  decide     Apply a final review decision
  cancel     Cancel a task
  agents     List agents and health
  mcp        Start the stdio Model Context Protocol (MCP) server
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
    case 'run':
      return runRun(rest, io);
    case 'status':
      return runStatus(rest, io);
    case 'decide':
      return runDecide(rest, io);
    case 'cancel':
      return runCancel(rest, io);
    case 'agents':
      return runAgents(rest, io);
    case 'mcp':
      return runMcp(rest, io);
    case 'run-once':
      return runOnce(rest, io);
    case 'serve':
      return runServe(rest, io);
    case 'trust':
      return runTrust(rest, io);
    // Hidden: how the core runs its embedded ACP adapters (see adapter.ts).
    case 'adapter':
      return runAdapter(rest, io);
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
