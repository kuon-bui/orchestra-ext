import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { SessionMode } from '@orchestra/protocol';
import { AgentRegistry, builtinAgents } from '../agents/registry.ts';
import type { AgentConfig } from '../agents/registry.ts';
import { ConfigService } from '../config/index.ts';
import { RunManager } from '../orchestrator/run-manager.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { openStore } from '../store/index.ts';
import { createTranscriptWriter } from '../store/transcript.ts';
import type { TranscriptWriter } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import { createLogger } from '../util/log.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import type { CliIo } from './io.ts';
import { createTerminalAsker } from './permission-asker.ts';
import { renderCoreEvent } from './render.ts';

export const RUN_ONCE_USAGE = `Usage: orchestra run-once --repo <path> --agent <id> --prompt <text> [options]

Runs one agent turn in a fresh git worktree, then commits the result on its own branch.

Options:
  --repo <path>            Git repository to work on (required)
  --agent <id>             Agent id: claude or codex (required)
  --prompt <text>          What the agent should do (required)
  --mode <edit|read_only>  Session mode (default: edit)
  --timeout-sec <n>        Hard limit for the whole run, in seconds

The worktree is kept so you can inspect it. The last line of output is a JSON summary.
Exit code: 0 when the run succeeded, 1 otherwise, 2 for bad arguments.
`;

class UsageError extends Error {}

type RunOnceArgs = {
  repo: string;
  agent: string;
  prompt: string;
  mode: Extract<SessionMode, 'edit' | 'read_only'>;
  timeoutSec?: number;
  agentCommand?: string;
  agentArgs: string[];
};

function parseRunOnceArgs(argv: string[]): RunOnceArgs | 'help' {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        agent: { type: 'string' },
        prompt: { type: 'string' },
        mode: { type: 'string' },
        'timeout-sec': { type: 'string' },
        // Hidden: lets tests and the single-binary spike point at an arbitrary ACP command.
        'agent-command': { type: 'string' },
        'agent-arg': { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (values.help) return 'help';
  for (const required of ['repo', 'agent', 'prompt'] as const) {
    if (!values[required]) throw new UsageError(`--${required} is required`);
  }
  const mode = values.mode ?? 'edit';
  if (mode !== 'edit' && mode !== 'read_only') throw new UsageError('--mode must be edit or read_only');
  let timeoutSec: number | undefined;
  if (values['timeout-sec'] !== undefined) {
    timeoutSec = Number(values['timeout-sec']);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new UsageError('--timeout-sec must be a positive number');
    }
  }
  return {
    repo: values.repo!,
    agent: values.agent!,
    prompt: values.prompt!,
    mode,
    timeoutSec,
    agentCommand: values['agent-command'],
    agentArgs: values['agent-arg'] ?? [],
  };
}

async function agentConfigFor(args: RunOnceArgs): Promise<AgentConfig> {
  const base = { transport: 'acp', roles: ['implementer'], maxConcurrent: 1 } satisfies Omit<
    AgentConfig,
    'id' | 'command'
  >;
  if (args.agentCommand !== undefined) {
    return { ...base, id: args.agent, command: args.agentCommand, args: args.agentArgs };
  }
  if (args.agent === 'mock') {
    // A dev dependency: only this test-only built-in needs it, so it is loaded on demand.
    let mockMain: string;
    try {
      mockMain = (await import('@orchestra/mock-agent')).MOCK_AGENT_MAIN;
    } catch {
      // The single executable does not bundle the mock agent.
      throw new UsageError(
        '--agent mock is not available in this build; use --agent-command <cmd> --agent-arg <a>',
      );
    }
    return { ...base, id: 'mock', command: process.execPath, args: [mockMain] };
  }
  const known = builtinAgents().find((a) => a.id === args.agent);
  if (!known) throw new UsageError(`unknown agent "${args.agent}" (known: claude, codex)`);
  return known;
}

export async function runOnce(argv: string[], io: CliIo): Promise<number> {
  const say = (line: string): void => void io.stdout.write(`${line}\n`);
  let args: RunOnceArgs | 'help';
  let config: AgentConfig;
  try {
    args = parseRunOnceArgs(argv);
    if (args === 'help') {
      io.stdout.write(RUN_ONCE_USAGE);
      return 0;
    }
    config = await agentConfigFor(args);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(`orchestra run-once: ${e.message}\n\n${RUN_ONCE_USAGE}`);
    return 2;
  }

  let repoPath: string;
  let store: ReturnType<typeof openStore>;
  try {
    repoPath = realpathSync.native(path.resolve(args.repo));
    store = openStore(repoPath);
  } catch (e) {
    io.stderr.write(`orchestra run-once: cannot open repository ${args.repo}: ${(e as Error).message}\n`);
    return 1;
  }

  const bus = createEventBus();
  bus.on('*', (event) => {
    const line = renderCoreEvent(event);
    if (line !== undefined) say(line);
  });

  // What the final summary reports; filled in as far as the run got, so a failure still prints it.
  const summary: {
    runId: string | null;
    state: string;
    commit: string | null;
    transcript: string | null;
    worktree: string | null;
    branch: string | null;
    error?: string;
  } = { runId: null, state: 'failed', commit: null, transcript: null, worktree: null, branch: null };
  let taskId: string | undefined;
  const clock = systemClock;
  let exitCode = 1;
  let configService: ConfigService | undefined;
  try {
    const logger = createLogger();
    const workspace = new WorkspaceManager({ repoPath, dataDir: repoDataDir(repoPath) });
    configService = new ConfigService({ repoPath });

    const baseCommit = await workspace.headCommit();
    const now = clock.now();
    const id = newId();
    store.tasks.insert({
      id,
      title: 'run-once',
      description: args.prompt,
      state: 'running',
      mode: 'auto',
      baseCommit,
      integrationBranch: `orchestra/${id}`,
      createdAt: now,
      updatedAt: now,
    });
    taskId = id;
    const branch = `orchestra/${id}-R1`;
    summary.branch = branch;
    const worktree = await workspace.createWorktree({
      taskId: id,
      key: 'R1',
      branch,
      startPoint: baseCommit,
    });
    summary.worktree = worktree;
    say(`worktree ${worktree} (branch ${branch})`);

    const registry = new AgentRegistry([config]);
    let transcript: TranscriptWriter | undefined;
    const manager = new RunManager({
      store,
      registry: registry.adapters(),
      broker: createPermissionBroker({
        store,
        publisher: createEventPublisher(store, bus),
        clock,
        asker: createTerminalAsker({ input: io.stdin, output: io.stdout }),
        logger,
        getRules: () => configService?.get().config.permissions ?? {},
      }),
      transcripts: (runId) => (transcript = createTranscriptWriter(repoPath, runId)),
      bus,
      logger,
      clock,
    });

    const { runId, done } = manager.start({
      taskId: id,
      kind: 'implement',
      agentId: config.id,
      cwd: worktree,
      mode: args.mode,
      prompt: args.prompt,
      timeouts: args.timeoutSec === undefined ? undefined : { hardTimeoutMs: args.timeoutSec * 1000 },
    });
    summary.runId = runId;
    const onSigint = (): void => void manager.cancel(runId);
    process.once('SIGINT', onSigint);
    const outcome = await done.finally(() => process.off('SIGINT', onSigint));
    summary.state = outcome.state;
    summary.transcript = transcript?.path ?? null;

    // Only a finished run is committed; a failed one leaves its partial work uncommitted for inspection.
    if (outcome.state === 'succeeded') {
      summary.commit = await workspace.commitAll(worktree, `[orchestra] R1: run-once (${config.id})`);
    }
    const taskState =
      outcome.state === 'succeeded' ? 'completed' : outcome.state === 'cancelled' ? 'cancelled' : 'failed';
    store.tasks.update(id, { state: taskState, updatedAt: clock.now() });
    exitCode = outcome.state === 'succeeded' ? 0 : 1;
  } catch (e) {
    summary.state = 'failed';
    summary.error = (e as Error).message;
    io.stderr.write(`orchestra run-once: ${summary.error}
`);
    try {
      if (taskId !== undefined) store.tasks.update(taskId, { state: 'failed', updatedAt: clock.now() });
    } catch {
      // The summary below matters more than the bookkeeping of a throwaway task.
    }
  } finally {
    configService?.close();
    store.close();
  }
  say(JSON.stringify(summary));
  return exitCode;
}
