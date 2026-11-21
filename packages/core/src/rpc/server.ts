import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { ErrorCodes, OrchestraError, PROTOCOL_VERSION, RPC_METHODS } from '@orchestra/protocol';
import type {
  ChatHostId,
  ClientRef,
  ConfigV1,
  CoreEvent,
  DiffEntry,
  PlanV1,
  ReviewDecision,
  RpcMethodName,
  RunKind,
  TaskBudget,
  TaskMode,
  TaskState,
  UiView,
} from '@orchestra/protocol';
import type { AgentRegistry } from '../agents/registry.ts';
import { CHAT_HOST_IDS, applyChatHosts, installShim, isDirOnPath, previewChatHosts, shimDir, shimPath } from '../chat-hosts/index.ts';
import { isSeaBinary } from '../util/sea.ts';
import type { ConfigService } from '../config/watch.ts';
import type { Engine } from '../orchestrator/engine.ts';
import type { RawPins } from '../orchestrator/model-pins.ts';
import { ModelSelector } from '../orchestrator/model-selector.ts';
import { forecastPlan } from '../orchestrator/plan-forecast.ts';
import type { Planner } from '../orchestrator/planner.ts';
import type { RunManager } from '../orchestrator/run-manager.ts';
import type { Scheduler } from '../orchestrator/scheduler.ts';
import type { TaskService } from '../orchestrator/task-service.ts';
import type { PermissionBroker } from '../policy/permission-broker.ts';
import type { Store } from '../store/index.ts';
import { readTranscript } from '../store/transcript.ts';
import { systemClock } from '../util/clock.ts';
import type { EventBus, EventListener } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import type { Logger } from '../util/log.ts';
import type { WorkspaceManager } from '../workspace/workspace-manager.ts';

import { CORE_VERSION } from '../index.ts';

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export type RpcServerOptions = {
  repoPath: string;
  token: string;
  port?: number;
  store: Store;
  bus: EventBus;
  logger: Logger;
  taskService?: TaskService;
  planner?: Planner;
  engine?: Engine;
  scheduler?: Scheduler;
  runManager?: RunManager;
  broker?: PermissionBroker;
  configService?: Pick<ConfigService, 'get'> & Partial<Pick<ConfigService, 'reload'>>;
  workspace?: WorkspaceManager;
  registry?: AgentRegistry;
  idleTimeoutMs?: number;
  authTimeoutMs?: number;
  onIdleShutdown?: () => void;
  /** Where and how `chatHosts.apply` installs the `orchestra` shim; defaults to the real per-user location. */
  shim?: {
    dir?: string;
    isSea?: () => boolean;
    execPath?: string;
    mainPath?: string;
    env?: NodeJS.ProcessEnv;
  };
};

export type RpcServer = {
  readonly port: number;
  readonly close: () => Promise<void>;
};

function safeTokenCompare(provided: string, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type ClientConnection = {
  ws: WebSocket;
  authenticated: boolean;
  clientName?: string;
  clientVersion?: string;
  clientKind?: 'cli' | 'ide' | 'probe';
  isIdeClient: boolean;
  subscriptions: Map<string, { taskId?: string }>;
};

function clientRefOf(conn: ClientConnection): ClientRef {
  return {
    clientKind: conn.clientKind ?? 'ide',
    clientName: conn.clientName ?? null,
  };
}

const TASK_EVENTS_DEFAULT_LIMIT = 500;
const TASK_EVENTS_MAX_LIMIT = 2000;

export async function createRpcServer(options: RpcServerOptions): Promise<RpcServer> {
  const {
    repoPath,
    token,
    port = 0,
    store,
    bus,
    logger,
    taskService,
    engine,
    runManager,
    broker,
    configService,
    workspace,
    registry,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    authTimeoutMs = 5000,
    onIdleShutdown,
  } = options;

  const shimEnv = options.shim?.env ?? process.env;
  const shimOptions = () => {
    const isSea = (options.shim?.isSea ?? isSeaBinary)();
    return {
      dir: options.shim?.dir ?? shimDir(shimEnv, process.platform, os.homedir()),
      isSea,
      execPath: options.shim?.execPath ?? process.execPath,
      version: CORE_VERSION,
      ...(options.shim?.mainPath ? { mainPath: options.shim.mainPath } : {}),
    };
  };
  const chatHostParams = (params: Record<string, unknown>) => {
    if (params['scope'] !== 'project') {
      throw new OrchestraError(ErrorCodes.InvalidParams, `chatHosts: only scope "project" is supported`);
    }
    const hosts = params['hosts'];
    if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => CHAT_HOST_IDS.includes(h))) {
      throw new OrchestraError(ErrorCodes.InvalidParams, `chatHosts: hosts must be a non-empty subset of ${CHAT_HOST_IDS.join(', ')}`);
    }
    return { hosts: hosts as ChatHostId[], disconnect: params['disconnect'] === true };
  };

  const fallbackSelector = new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 });
  const connections = new Set<ClientConnection>();
  let hasEverConnected = false;
  let idleTimer: NodeJS.Timeout | undefined;

  function hasActiveRuns(): boolean {
    try {
      const row = store.db.sqlite
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued', 'starting', 'running') LIMIT 1")
        .get();
      return row !== undefined;
    } catch {
      return false;
    }
  }

  function resetIdleCheck(): void {
    if (idleTimeoutMs <= 0) return;
    if (!hasEverConnected) return;

    const hasClients = connections.size > 0;
    const activeRuns = hasActiveRuns();
    if (!hasClients && !activeRuns) {
      if (!idleTimer) {
        idleTimer = setTimeout(() => {
          logger.info('rpc: idle shutdown triggered');
          onIdleShutdown?.();
        }, idleTimeoutMs);
      }
    } else {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    }
  }

  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 10 * 1024 * 1024 });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // 1. Origin header check: browser web sockets on localhost are strictly forbidden
    if (req.headers.origin !== undefined) {
      logger.warn('rpc: rejected upgrade request with Origin header', { origin: req.headers.origin });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    // 2. Path check: only /rpc is accepted
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/rpc') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    hasEverConnected = true;
    const conn: ClientConnection = {
      ws,
      authenticated: false,
      isIdeClient: false,
      subscriptions: new Map(),
    };
    connections.add(conn);
    resetIdleCheck();

    let authTimer: NodeJS.Timeout | undefined;
    if (authTimeoutMs > 0) {
      authTimer = setTimeout(() => {
        if (!conn.authenticated) {
          try {
            ws.close(4001, 'Authentication timeout');
          } catch {
            // ignore
          }
        }
      }, authTimeoutMs);
    }

    ws.on('message', async (data: Buffer | string) => {
      try {
        let rawText: string;
        if (typeof data === 'string') rawText = data;
        else if (Buffer.isBuffer(data)) rawText = data.toString('utf8');
        else rawText = Buffer.from(data as ArrayBuffer).toString('utf8');

        let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(rawText);
        } catch {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON' },
            }),
          );
          return;
        }

        if (typeof req !== 'object' || req === null || Array.isArray(req)) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Invalid Request: payload must be a JSON object' },
            }),
          );
          return;
        }

        const id = req.id ?? null;
        const method = req.method as RpcMethodName | undefined;
        const params = req.params ?? {};

        if (!conn.authenticated) {
          if (method !== 'hello') {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: ErrorCodes.Unauthorized,
                  message: 'Unauthorized: first RPC call must be hello',
                },
              }),
            );
            ws.close(4001, 'Unauthorized');
            return;
          }

          const providedToken = typeof params['token'] === 'string' ? params['token'] : '';
          if (!safeTokenCompare(providedToken, token)) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: ErrorCodes.Unauthorized,
                  message: 'Unauthorized: invalid token',
                },
              }),
            );
            ws.close(4001, 'Unauthorized');
            return;
          }

          const clientProtocolVersion = params['protocolVersion'];
          if (clientProtocolVersion !== PROTOCOL_VERSION) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32602,
                  message: `protocolVersion mismatch: client has ${clientProtocolVersion}, core has ${PROTOCOL_VERSION}`,
                  data: {
                    clientProtocolVersion,
                    coreProtocolVersion: PROTOCOL_VERSION,
                  },
                },
              }),
            );
            ws.close(4002, 'Protocol version mismatch');
            return;
          }

          conn.authenticated = true;
          conn.clientName = typeof params['clientName'] === 'string' ? params['clientName'] : undefined;
          conn.clientVersion = typeof params['clientVersion'] === 'string' ? params['clientVersion'] : undefined;
          const rawKind = params['clientKind'];
          const validKind =
            rawKind === 'cli' || rawKind === 'ide' || rawKind === 'probe' ? rawKind : undefined;
          // Without a valid clientKind the name decides (spec §5.2b): the CLI (`cli`, `cli-run`, `cli-decide`, …)
          // and the MCP server (`mcp`) are `cli`, `probe` is `probe`, anything else is an IDE.
          const name = conn.clientName ?? '';
          const clientKind =
            validKind ??
            (name === 'cli' || name.startsWith('cli-') || name === 'mcp'
              ? 'cli'
              : name === 'probe'
                ? 'probe'
                : 'ide');
          conn.clientKind = clientKind;
          conn.isIdeClient = clientKind === 'ide';

          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = undefined;
          }

          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                coreVersion: CORE_VERSION,
                protocolVersion: PROTOCOL_VERSION,
                capabilities: ['events', 'streaming', 'tools'],
              },
            }),
          );
          return;
        }

        if (!method || !RPC_METHODS.includes(method)) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Method not found: ${String(method)}` },
            }),
          );
          return;
        }

        try {
          const result = await handleRpcMethod(conn, method, params);
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null }));
        } catch (err: unknown) {
          if (err instanceof OrchestraError) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.data !== undefined ? { data: err.data } : {}),
                },
              }),
            );
          } else {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32603,
                  message: (err as Error).message || 'Internal error',
                },
              }),
            );
          }
        }
      } catch (fatalErr) {
        logger.error('rpc: fatal error processing message', { error: String(fatalErr) });
      }
    });

    ws.on('close', () => {
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = undefined;
      }
      connections.delete(conn);
      resetIdleCheck();
    });
  });

  async function handleRpcMethod(
    conn: ClientConnection,
    method: RpcMethodName,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'hello':
        return {
          coreVersion: CORE_VERSION,
          protocolVersion: PROTOCOL_VERSION,
          capabilities: ['events', 'streaming', 'tools'],
        };

      case 'agents.list': {
        if (!registry) return [];
        return await registry.listAgents();
      }

      case 'agents.check': {
        if (!registry) {
          return { ready: false, installed: false, authenticated: 'unknown', detail: 'no registry' };
        }
        const agentId = String(params['agentId'] ?? '');
        // An explicit check: probed again, and a missing Claude Code may start downloading in the background.
        await registry.refreshHealth([agentId], 'check');
        return (
          registry.cachedHealth(agentId) ?? {
            ready: false,
            installed: false,
            authenticated: 'unknown',
          }
        );
      }

      case 'task.create': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        const task = await taskService.createTask({
          title: String(params['title'] ?? ''),
          description: String(params['description'] ?? ''),
          mode: params['mode'] as TaskMode,
          scope: params['scope'] as string[] | undefined,
          budget: params['budget'] as TaskBudget | undefined,
          plannerAgent: params['plannerAgent'] as string | undefined,
          models: params['models'] as RawPins | undefined,
          clientRequestId: params['clientRequestId'] as string | undefined,
          client: clientRefOf(conn),
        });
        if (engine && (task.state === 'draft' || task.state === 'planning')) {
          engine.startTask(task.id);
        }
        return { taskId: task.id };
      }

      case 'task.list': {
        if (!taskService) return { items: [], nextCursor: null };
        return taskService.listTasks({
          state: params['state'] as TaskState | undefined,
          limit: params['limit'] as number | undefined,
          cursor: params['cursor'] as string | undefined,
        });
      }

      case 'task.get': {
        const taskId = String(params['taskId']);
        if (!taskService) throw new OrchestraError(ErrorCodes.NotFound, `Task ${taskId} not found`);
        return taskService.getTask(taskId, { progress: true });
      }

      case 'task.events': {
        const taskId = String(params['taskId']);
        if (!store.tasks.get(taskId)) throw new OrchestraError(ErrorCodes.NotFound, `Task ${taskId} not found`);
        const afterSeq = typeof params['afterSeq'] === 'number' ? Math.max(0, params['afterSeq']) : 0;
        const asked = typeof params['limit'] === 'number' ? Math.trunc(params['limit']) : TASK_EVENTS_DEFAULT_LIMIT;
        const limit = Math.min(Math.max(asked, 1), TASK_EVENTS_MAX_LIMIT);
        // One extra row tells whether more remain.
        const rows = store.events.since(afterSeq, taskId, limit + 1);
        const events = rows.slice(0, limit);
        return { events, nextSeq: rows.length > limit ? (events.at(-1)?.seq ?? null) : null };
      }

      case 'task.pause': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        await taskService.transitionTask(String(params['taskId']), 'paused', 'user pause');
        return null;
      }

      case 'task.resume': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        await taskService.resumeTask(String(params['taskId']), {
          reason: 'user resume',
          budget: params['budget'] as TaskBudget | undefined,
        });
        return null;
      }

      case 'task.continue': {
        if (!engine) throw new OrchestraError(ErrorCodes.InvalidState, 'Engine not configured');
        await engine.continueTask(String(params['taskId']), {
          plannerAgent: params['plannerAgent'] as string | undefined,
          models: params['models'] as RawPins | undefined,
          ...(params['clearModels'] !== undefined ? { clearModels: params['clearModels'] as RunKind[] } : {}),
          budget: params['budget'] as TaskBudget | undefined,
          confirmMainRepo: params['confirmMainRepo'] === true,
          client: clientRefOf(conn),
        });
        return null;
      }

      case 'task.cancel': {
        if (engine) {
          await engine.cancelTask(String(params['taskId']));
        } else if (taskService) {
          await taskService.transitionTask(String(params['taskId']), 'cancelled', 'user cancel');
        } else {
          throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        }
        return null;
      }

      case 'plan.update': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        const taskId = String(params['taskId']);
        const baseVersion =
          typeof params['baseVersion'] === 'number' ? params['baseVersion'] : undefined;
        if (baseVersion === undefined) {
          throw new OrchestraError(ErrorCodes.InvalidParams, 'plan.update requires numeric baseVersion');
        }
        const body = params['body'] as PlanV1;
        const planRecord = await taskService.savePlan(taskId, body, 'user', baseVersion);
        return { version: planRecord.version };
      }

      case 'plan.approve': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        await taskService.approvePlan(String(params['taskId']), Number(params['version']), clientRefOf(conn));
        return null;
      }

      case 'plan.forecast': {
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        const taskId = String(params['taskId']);
        const version = Number(params['version']);
        const detail = taskService.getTask(taskId);
        const plan = detail.plans.find((p) => p.version === version);
        if (!plan) throw new OrchestraError(ErrorCodes.NotFound, `plan v${version} of task ${taskId} not found`);
        const config = configService?.get().config;
        const listed = config?.roles?.implementers ?? registry?.ids() ?? [];
        const implementers = [...new Set(listed)].filter((id) =>
          registry?.config(id)?.roles.includes('implementer'),
        );
        const selector = engine?.selector ?? fallbackSelector;
        return forecastPlan(plan.body, {
          pins: detail.task.models,
          agents: (id) => registry?.config(id),
          implementers,
          models: (id) => registry?.models(id),
          select: (input) => selector.select(input),
        });
      }

      case 'subtask.retry': {
        const subtaskId = String(params['subtaskId']);
        const agentId = params['agentId'] ? String(params['agentId']) : undefined;
        if (engine) {
          return engine.retrySubtask(subtaskId, agentId);
        }
        if (!taskService) throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        if (agentId) {
          await taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
        }
        await taskService.transitionSubtask(subtaskId, 'ready', 'user retry');
        return { runId: newId() };
      }

      case 'subtask.reassign': {
        const subtaskId = String(params['subtaskId']);
        const agentId = String(params['agentId']);
        if (engine) {
          await engine.reassignSubtask(subtaskId, agentId);
        } else if (taskService) {
          await taskService.updateSubtask(subtaskId, { assignedAgent: agentId });
        } else {
          throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        }
        return null;
      }

      case 'subtask.skip': {
        const subtaskId = String(params['subtaskId']);
        const reason = String(params['reason'] ?? '');
        if (engine) {
          await engine.skipSubtask(subtaskId, reason);
        } else if (taskService) {
          await taskService.transitionSubtask(subtaskId, 'skipped', reason);
        } else {
          throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        }
        return null;
      }

      case 'run.cancel': {
        if (!runManager) throw new OrchestraError(ErrorCodes.InvalidState, 'RunManager not configured');
        await runManager.cancel(String(params['runId']));
        return null;
      }

      case 'permission.respond': {
        if (!broker) throw new OrchestraError(ErrorCodes.InvalidState, 'PermissionBroker not configured');
        broker.respond(String(params['requestId']), String(params['optionId']), clientRefOf(conn));
        return null;
      }

      case 'review.decide': {
        const taskId = String(params['taskId']);
        const decision = params['decision'] as ReviewDecision;
        const feedback = params['feedback'] ? String(params['feedback']) : undefined;
        const targetBranch = params['targetBranch'] ? String(params['targetBranch']) : undefined;
        const client = clientRefOf(conn);
        if (engine) {
          await engine.decideReview({ taskId, decision, feedback, targetBranch, client });
        } else if (taskService) {
          const extra = { decidedBy: client };
          if (decision === 'reject') {
            await taskService.transitionTask(taskId, 'cancelled', 'review rejected', extra);
          } else if (decision === 'keep_branch') {
            await taskService.transitionTask(taskId, 'completed', 'review approved', extra);
          } else if (decision === 'request_changes') {
            await taskService.transitionTask(taskId, 'running', 'changes requested', { feedback, ...extra });
          } else if (decision === 'merge') {
            await taskService.transitionTask(taskId, 'completed', 'merged', extra);
          }
        } else {
          throw new OrchestraError(ErrorCodes.InvalidState, 'TaskService not configured');
        }
        return null;
      }

      case 'diff.list': {
        if (!workspace) return [];
        const taskId = String(params['taskId']);
        const task = store.tasks.get(taskId);
        if (!task) throw new OrchestraError(ErrorCodes.NotFound, `Task ${taskId} not found`);

        let leftRef = task.baseCommit;
        let rightRef = task.integrationBranch;
        const subtaskId = params['subtaskId'] as string | undefined;
        if (subtaskId) {
          const subtask = store.subtasks.get(subtaskId);
          if (subtask) {
            leftRef = subtask.baseCommit ?? task.baseCommit;
            rightRef = subtask.headCommit ?? subtask.branch ?? 'HEAD';
          }
        }
        const diffs = await workspace.diffNameStatus(leftRef, rightRef);
        return diffs.map((d): DiffEntry => {
          let status: DiffEntry['status'] = 'modified';
          if (d.status.startsWith('A')) status = 'added';
          else if (d.status.startsWith('D')) status = 'deleted';
          else if (d.status.startsWith('R')) status = 'renamed';
          return {
            path: d.path,
            status,
            leftRef,
            rightRef,
          };
        });
      }

      case 'file.readAtRef': {
        if (!workspace) throw new OrchestraError(ErrorCodes.InvalidState, 'WorkspaceManager not configured');
        const ref = String(params['ref']);
        if (ref.startsWith('-')) {
          throw new OrchestraError(ErrorCodes.InvalidParams, 'Invalid git ref: cannot start with a dash');
        }
        const content = await workspace.readFileAtRef(ref, String(params['path']));
        return { content };
      }

      case 'events.subscribe': {
        const subscriptionId = newId();
        const taskId = params['taskId'] as string | undefined;
        conn.subscriptions.set(subscriptionId, { taskId });

        const sinceSeq = params['sinceSeq'] as number | undefined;
        if (typeof sinceSeq === 'number') {
          const missed = store.events.since(sinceSeq, taskId);
          for (const ev of missed) {
            conn.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: ev }));
          }
        }
        // The newest seq right now: everything replayed above is at or below it, every live event comes after it.
        return { subscriptionId, lastSeq: store.events.lastSeq() };
      }

      case 'transcript.get': {
        const records = readTranscript(
          repoPath,
          String(params['runId']),
          (params['offset'] as number | undefined) ?? 0,
          params['limit'] as number | undefined,
        );
        return { lines: records.map((r) => JSON.stringify(r)) };
      }

      case 'config.get': {
        if (!configService) return { config: {} as ConfigV1, errors: [] };
        const loaded = configService.get();
        return { config: loaded.config, errors: loaded.errors };
      }

      case 'config.reload': {
        if (!configService) return { config: {} as ConfigV1, errors: [] };
        const loaded =
          typeof configService.reload === 'function' ? configService.reload() : configService.get();
        return { config: loaded.config, errors: loaded.errors };
      }

      case 'chatHosts.preview': {
        const { hosts, disconnect } = chatHostParams(params);
        const files = previewChatHosts(repoPath, hosts, disconnect);
        const shim = shimOptions();
        return { files, shim: { path: shimPath(shim), onPath: isDirOnPath(shim.dir, shimEnv, process.platform) } };
      }

      case 'chatHosts.apply': {
        const { hosts, disconnect } = chatHostParams(params);
        const rawExpected = params['expected'];
        if (!Array.isArray(rawExpected)) {
          throw new OrchestraError(ErrorCodes.InvalidParams, 'chatHosts.apply requires expected [{path, beforeHash}]');
        }
        const expected = rawExpected.map((e: { path?: unknown; beforeHash?: unknown }) => ({
          path: String(e?.path),
          beforeHash: String(e?.beforeHash ?? ''),
        }));
        const written = applyChatHosts(repoPath, hosts, disconnect, expected);
        logger.info('chatHosts.apply', { hosts, disconnect, written, client: clientRefOf(conn) });
        if (disconnect) return { written };
        const options = shimOptions();
        const shim = installShim(options);
        if (shim.status === 'locked') logger.warn('chatHosts.apply: shim is in use, kept the old one', { path: shim.path });
        return { written, shim: { ...shim, onPath: isDirOnPath(options.dir, shimEnv, process.platform) } };
      }

      case 'ui.reveal': {
        const ideClients = [...connections].filter((c) => c.authenticated && c.isIdeClient);
        if (ideClients.length === 0) {
          throw new OrchestraError(ErrorCodes.NoIdeClient, 'No IDE client connected');
        }
        const taskId = String(params['taskId'] ?? '');
        const view = (params['view'] as UiView | undefined) ?? 'board';
        const event: CoreEvent = {
          seq: 0,
          taskId,
          type: 'ui.reveal_requested',
          ts: Date.now(),
          payload: { taskId, view },
        };
        for (const ide of ideClients) {
          ide.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: event }));
        }
        return null;
      }
    }
  }

  // Event bus listener: push matching live events to subscribers
  const eventListener: EventListener = (event: CoreEvent) => {
    if (event.type === 'run.started' || event.type === 'run.ended' || event.type === 'task.state_changed') {
      resetIdleCheck();
    }
    for (const conn of connections) {
      if (!conn.authenticated) continue;
      for (const sub of conn.subscriptions.values()) {
        if (sub.taskId === undefined || sub.taskId === event.taskId) {
          try {
            conn.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: event }));
          } catch {
            // Ignore socket send error on closing socket
          }
          break;
        }
      }
    }
  };
  bus.on('*', eventListener);

  await new Promise<void>((resolve, reject) => {
    httpServer.listen(port, '127.0.0.1', () => resolve());
    httpServer.once('error', reject);
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;

  resetIdleCheck();

  return {
    port: actualPort,
    async close() {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      bus.off('*', eventListener);
      for (const conn of connections) {
        try {
          conn.ws.close();
        } catch {
          // ignore
        }
      }
      connections.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          httpServer.close(() => resolve());
        });
      });
    },
  };
}
