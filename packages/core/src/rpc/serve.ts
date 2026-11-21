import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PROTOCOL_VERSION } from '@orchestra/protocol';
import { agentWanted } from '../agents/wanted.ts';
import { refreshExistingShim, shimDir } from '../chat-hosts/index.ts';
import type { CliIo } from '../cli/io.ts';
import { ConfigService } from '../config/watch.ts';
import { CORE_VERSION } from '../index.ts';
import { Engine } from '../orchestrator/engine.ts';
import { createPermissionBroker } from '../policy/permission-broker.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { openStore } from '../store/index.ts';
import { systemClock } from '../util/clock.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createLogger } from '../util/log.ts';
import { isSeaBinary } from '../util/sea.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import { CoreAlreadyRunningError, acquireCoreLock, releaseCoreLock, updateCoreLock } from './lock.ts';
import { purgeOldTasks, recover } from '../orchestrator/recovery.ts';
import { createRpcServer } from './server.ts';

export const SERVE_USAGE = `Usage: orchestra serve --repo <path> [options]

Start the Orchestra background core server for a repository.

Options:
  --repo <path>              Path to the git repository (required)
  --port <n>                 Port to bind WebSocket server to (default: random free port)
  --idle-timeout-sec <n>     Seconds of inactivity before auto-shutdown (default: 600)
  -h, --help                 Show this help message

Exit codes:
  0 on clean exit
  1 on error
  2 on usage error
  3 if another core is already running for the repository
`;

export type ServeDeps = {
  /** The shim refreshed at start; defaults to the real per-user location and this process. */
  shim?: { dir?: string; isSea?: () => boolean; execPath?: string };
};

export async function runServe(argv: string[], io: CliIo, deps: ServeDeps = {}): Promise<number> {
  let values: {
    repo?: string;
    port?: string;
    'idle-timeout-sec'?: string;
    help?: boolean;
  };

  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        port: { type: 'string' },
        'idle-timeout-sec': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    io.stderr.write(`orchestra serve: ${(err as Error).message}\n\n${SERVE_USAGE}`);
    return 2;
  }

  if (values.help) {
    io.stdout.write(SERVE_USAGE);
    return 0;
  }

  if (!values.repo) {
    io.stderr.write(`orchestra serve: --repo is required\n\n${SERVE_USAGE}`);
    return 2;
  }

  const repoPath = path.resolve(values.repo);
  const port = values.port ? Number.parseInt(values.port, 10) : 0;
  const idleTimeoutSec = values['idle-timeout-sec'] ? Number.parseFloat(values['idle-timeout-sec']) : 600;
  const token = randomBytes(32).toString('hex');

  try {
    await acquireCoreLock(repoPath, {
      port,
      token,
      pid: process.pid,
      coreVersion: CORE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
    });
  } catch (err) {
    if (err instanceof CoreAlreadyRunningError) {
      io.stderr.write(
        `Another Orchestra core is already running on port ${err.lock.port} (PID ${err.lock.pid})\n`,
      );
      return 3;
    }
    io.stderr.write(`orchestra serve: failed to acquire lock: ${(err as Error).message}\n`);
    return 1;
  }

  const dataDir = repoDataDir(repoPath);
  const logger = createLogger({ dir: path.join(dataDir, 'logs') });

  // Keep an existing `orchestra` shim on the newest core; creating one is left to chatHosts.apply.
  try {
    const shim = refreshExistingShim({
      dir: deps.shim?.dir ?? shimDir(process.env, process.platform, os.homedir()),
      isSea: (deps.shim?.isSea ?? isSeaBinary)(),
      execPath: deps.shim?.execPath ?? process.execPath,
      version: CORE_VERSION,
    });
    if (shim?.status === 'written') logger.info('serve: refreshed the orchestra shim', { path: shim.path });
    if (shim?.status === 'locked')
      logger.warn('serve: orchestra shim is in use, kept the old one', { path: shim.path });
  } catch (err) {
    logger.warn('serve: could not refresh the orchestra shim', { error: (err as Error).message });
  }
  const store = openStore(repoPath);
  const bus = createEventBus();
  const publisher = createEventPublisher(store, bus);
  const workspace = new WorkspaceManager({ repoPath, dataDir });
  const configService = new ConfigService({ repoPath });
  const broker = createPermissionBroker({
    store,
    publisher,
    clock: systemClock,
    logger,
    getRules: () => configService.get().config.permissions ?? {},
  });

  const engine = new Engine({
    store,
    bus,
    workspace,
    configService,
    broker,
    logger,
    // agy is probed only when the config or a task in flight names it (a probe opens a real session).
    registryOptions: { wanted: (id) => agentWanted(id, configService.get().config, store) },
  });

  const config = configService.get().config;
  await recover({
    store,
    workspace,
    repoPath,
    logger,
    publisher,
    startPlanning: (taskId) => engine.startTask(taskId),
    startIntegration: (taskId) => engine.integrate(taskId),
    tickTask: (taskId) => engine.scheduler.tick(taskId),
    resumeTask: (taskId) => engine.resumeTask(taskId),
    setSubtaskReady: async (subtaskId) => {
      await engine.taskService.transitionSubtask(subtaskId, 'ready', 'core_restart');
    },
    setSubtaskBlocked: async (subtaskId, reason) => {
      await engine.taskService.transitionSubtask(subtaskId, 'blocked', reason);
    },
    clock: systemClock,
    branchPrefix: config.git?.branchPrefix,
  });
  await purgeOldTasks({
    store,
    repoPath,
    retentionDays: config.retentionDays ?? 30,
  });

  engine.start();

  let shutdownTrigger: (() => void) | undefined;
  const shutdownPromise = new Promise<void>((resolve) => {
    shutdownTrigger = resolve;
  });

  let server: Awaited<ReturnType<typeof createRpcServer>>;
  try {
    server = await createRpcServer({
      repoPath,
      token,
      port,
      store,
      bus,
      logger,
      taskService: engine.taskService,
      planner: engine.planner,
      engine,
      scheduler: engine.scheduler,
      runManager: engine.runManager,
      broker,
      configService,
      workspace,
      registry: engine.registry,
      idleTimeoutMs: idleTimeoutSec * 1000,
      onIdleShutdown: () => {
        shutdownTrigger?.();
      },
    });
  } catch (err) {
    io.stderr.write(`orchestra serve: failed to start server: ${(err as Error).message}\n`);
    engine.dispose();
    configService.close();
    store.close();
    releaseCoreLock(repoPath, { pid: process.pid, token });
    return 1;
  }

  updateCoreLock(repoPath, { port: server.port }, { pid: process.pid, token });

  io.stdout.write(`Orchestra core listening on ws://127.0.0.1:${server.port}/rpc\n`);

  const onSignal = () => {
    logger.info('orchestra serve: received shutdown signal');
    shutdownTrigger?.();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await shutdownPromise;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await server.close();
    await engine.settled();
    engine.dispose();
    configService.close();
    store.close();
    releaseCoreLock(repoPath, { pid: process.pid, token });
  }

  return 0;
}
