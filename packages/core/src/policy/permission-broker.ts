import path from 'node:path';
import type { ClientRef, PermissionMode, PermissionOption, SessionMode } from '@orchestra/protocol';
import type { PermissionDecision, PermissionRequest, PolicyVerdict, SessionHooks } from '../agents/types.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { PermissionRequestRecord, Repos } from '../store/repos.ts';
import type { Clock } from '../util/clock.ts';
import { newId } from '../util/ids.ts';
import type { Logger } from '../util/log.ts';
import { ensureInside } from '../util/path-guard.ts';
import {
  canonicalizeAllowCommand,
  checkDenySafetyNet,
  commandLineOf,
  extractLeafCommands,
  hasShellSyntax,
  matchesCommand,
  normalizeCommandLine,
} from './command-match.ts';

export type { PermissionMode };
export type ToolKind = 'fs_read' | 'fs_write' | 'terminal' | 'other';
export type Verdict = 'allow' | 'deny' | 'ask';
export type DecisionReason =
  | 'deny_list'
  | 'outside_worktree'
  | 'read_only'
  | 'allow_list'
  | 'allow_always'
  | 'in_worktree'
  | 'sensitive_env'
  | 'needs_user'
  | 'network'
  | 'network_denied'
  | 'allow_listed';
export type Decision = { verdict: Verdict; reason: DecisionReason };

export type DecideInput = {
  runMode: PermissionMode;
  tool: ToolKind;
  /** Canonical command line (`commandLineOf`). */
  command?: string;
  /** Absolute, or relative to the worktree. */
  paths?: string[];
  worktree: string;
  /** Environment entries the agent asked to run `command` with. */
  env?: Record<string, string>;
};

export type PolicyRules = {
  denyCommands: string[];
  allowCommands: string[];
  network?: 'ask' | 'allow' | 'deny';
  defaultMode?: PermissionMode;
};

// Spec §13: push, recursive delete and network download are never allowed.
export const DEFAULT_DENY_COMMANDS = ['git push *', 'rm -rf *', 'curl *', 'wget *'];

export const NETWORK_COMMAND_PATTERNS = [
  'curl *',
  'wget *',
  'npm install *',
  'npm i *',
  'pip install *',
  'pip3 install *',
  'git fetch *',
  'git pull *',
  'git clone *',
  'Invoke-WebRequest *',
  'iwr *',
];

export function isNetworkCommand(commandLine: string): boolean {
  const leaves = extractLeafCommands(commandLine);
  const targets = leaves.length > 0 ? leaves : [commandLine];
  return targets.some((target) => NETWORK_COMMAND_PATTERNS.some((p) => matchesCommand(p, target)));
}

// Variables that change which binary runs or how it behaves, so a command allowed by name is no
// longer the command that was approved. Matched case-insensitively (Windows env names are).
const SENSITIVE_ENV =
  /^(?:HOME|USERPROFILE|PATH|PATHEXT|NODE_OPTIONS|NODE_PATH|COMSPEC|SHELL|BASH_ENV|ENV|GIT_.*|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*)$/i;

export function hasSensitiveEnv(env: Record<string, string> | undefined): boolean {
  return env !== undefined && Object.keys(env).some((key) => SENSITIVE_ENV.test(key));
}

export function permissionModeOf(mode: SessionMode, defaultMode: PermissionMode = 'ask'): PermissionMode {
  return mode === 'read_only' ? 'read_only' : defaultMode;
}

function allInside(worktree: string, paths: string[]): boolean {
  try {
    for (const p of paths) ensureInside(worktree, path.resolve(worktree, p), { allowRoot: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Order follows spec §13: deny list, worktree boundary, network policy, run mode, allow list, then user.
 * Reads and writes inside the worktree need no question (spec §13 mode table).
 */
export function explain(
  input: DecideInput,
  rules: Partial<PolicyRules> = {},
  taskAllowAlways?: ReadonlySet<string>,
): Decision {
  const { runMode, tool, command, paths = [], worktree, env } = input;
  const deny = (reason: DecisionReason): Decision => ({ verdict: 'deny', reason });

  const denyPatterns = rules.denyCommands ?? DEFAULT_DENY_COMMANDS;
  if (command !== undefined) {
    const leafCommands = extractLeafCommands(command);
    const targets = leafCommands.length > 0 ? leafCommands : [command];
    if (targets.some((leaf) => denyPatterns.some((p) => matchesCommand(p, leaf)))) {
      return deny('deny_list');
    }
    if (checkDenySafetyNet(command, denyPatterns)) {
      return deny('deny_list');
    }
  }
  if (!allInside(worktree, paths)) return deny('outside_worktree');

  const allowTarget = command !== undefined ? canonicalizeAllowCommand(command) : undefined;
  const normalized = allowTarget !== undefined ? normalizeCommandLine(allowTarget) : undefined;
  const isAlwaysAllowed =
    normalized !== undefined && taskAllowAlways?.has(normalized) && !hasSensitiveEnv(env);
  if (isAlwaysAllowed) {
    return runMode === 'read_only' ? deny('read_only') : { verdict: 'allow', reason: 'allow_always' };
  }

  if (tool === 'terminal' && command !== undefined && isNetworkCommand(command)) {
    const net = rules.network ?? 'ask';
    if (net === 'deny') return deny('network_denied');
    if (net === 'ask') {
      if (runMode === 'read_only') return deny('read_only');
      if (runMode === 'allow_listed') return deny('allow_listed');
      return { verdict: 'ask', reason: 'network' };
    }
  }

  switch (tool) {
    case 'fs_read':
      return { verdict: 'allow', reason: 'in_worktree' };
    case 'fs_write':
      return runMode === 'read_only' ? deny('read_only') : { verdict: 'allow', reason: 'in_worktree' };
    case 'terminal': {
      if (runMode === 'read_only') return deny('read_only');

      // Auto-allow via allowCommands requires simple commands without shell syntax.
      const allowsShell = allowTarget !== undefined && !hasShellSyntax(allowTarget);
      const isListedInAllowCommands =
        allowsShell &&
        (rules.allowCommands ?? []).some((p) => matchesCommand(p, allowTarget));

      if (isListedInAllowCommands) {
        if (hasSensitiveEnv(env)) {
          return runMode === 'allow_listed'
            ? deny('sensitive_env')
            : { verdict: 'ask', reason: 'sensitive_env' };
        }
        return { verdict: 'allow', reason: 'allow_list' };
      }

      if (runMode === 'allow_listed') return deny('allow_listed');
      return { verdict: 'ask', reason: 'needs_user' };
    }
    case 'other':
      if (runMode === 'read_only') return deny('read_only');
      if (runMode === 'allow_listed') return deny('allow_listed');
      return { verdict: 'ask', reason: 'needs_user' };
  }
}

export function decide(
  input: DecideInput,
  rules: Partial<PolicyRules> = {},
  taskAllowAlways?: ReadonlySet<string>,
): Verdict {
  return explain(input, rules, taskAllowAlways).verdict;
}

export type AskRequest = {
  id: string;
  runId: string;
  taskId: string;
  tool: string;
  detail: unknown;
  options: PermissionOption[];
};

/** Resolves with the chosen `optionId`, or `'deny'`. Aborted when the run is cancelled. */
export type Asker = (request: AskRequest, signal: AbortSignal) => Promise<string>;

export type BrokerOptions = Partial<PolicyRules> & {
  store: Pick<Repos, 'permissions'>;
  publisher: EventPublisher;
  clock: Pick<Clock, 'now'>;
  asker?: Asker;
  logger: Logger;
  askTimeoutSec?: number;
  /** Dynamically resolves rules (e.g. from ConfigService) on each check. */
  getRules?: () => Partial<PolicyRules>;
};

export type RunPermissionContext = {
  runId: string;
  taskId: string;
  mode: SessionMode;
  permissionMode?: PermissionMode;
  /** Real path of the run's worktree. */
  worktree: string;
  /** Aborted when the run is cancelled; ends a pending question to the user about a terminal command. */
  signal?: AbortSignal;
};

export type VerifyDecisionInput = {
  taskId: string;
  /** The command line as configured (run through a shell). */
  command: string;
  /** Where the config or the approved plan listed it. */
  source: 'config' | 'plan';
  /** Patterns of the current config, checked on top of the broker's own deny list. */
  denyCommands?: readonly string[];
  /**
   * The plan was approved by the core itself (task mode `auto`), so nobody approved its verify commands:
   * only a simple command (no shell syntax) that `allowCommands` lists may run.
   */
  autoApprovedPlan?: boolean;
  /** Patterns of the current config, on top of the broker's own allow list. */
  allowCommands?: readonly string[];
};

export type VerifyDecision = {
  verdict: 'allow' | 'deny';
  reason: 'deny_list' | 'unapproved_plan_verify' | 'allow_list' | 'approved_config' | 'approved_plan';
};

export type PermissionBroker = {
  effectiveMode?(mode: SessionMode): PermissionMode;
  hooksFor(
    ctx: RunPermissionContext,
  ): Pick<SessionHooks, 'onPermission' | 'onFsRead' | 'onFsWrite' | 'onTerminal'>;
  /**
   * Spec section 8, step "Tích hợp": a verify command was approved with the config or the plan, so the policy
   * decides it alone and nobody is asked. It is denied when it matches a deny list; a command of a plan that
   * nobody approved (`autoApprovedPlan`) is also denied unless it is a simple command `allowCommands` lists;
   * anything else is allowed. The decision
   * is published as `permission.resolved` (`decidedBy: 'policy'`, `tool: 'verify'`); it has no
   * `permission_requests` row, those belong to a run.
   */
  decideVerify(input: VerifyDecisionInput): VerifyDecision;
  /** Answer a pending permission question (from user RPC or UI). Returns false if not found. */
  respond(requestId: string, optionId: string, client?: ClientRef): boolean;
};

type Decided = NonNullable<PermissionRequestRecord['decision']>;
type DecidedBy = NonNullable<PermissionRequestRecord['decidedBy']>;

const TERMINAL_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow in this task', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

const decisionOfKind = (kind: PermissionOption['kind']): Decided =>
  kind.startsWith('allow') ? (kind as Decided) : 'reject';

type Classified = { tool: ToolKind; command?: string; paths: string[] };

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

function extractCommand(detail: unknown): string | undefined {
  const d = asRecord(detail);
  const raw = asRecord(d.rawInput);
  const rawCommand = d.command ?? raw.command;
  const rawArgs = Array.isArray(d.args)
    ? d.args.map(String)
    : Array.isArray(raw.args)
      ? raw.args.map(String)
      : undefined;
  if (typeof rawCommand === 'string') {
    return rawArgs ? commandLineOf(rawCommand, rawArgs) : rawCommand;
  }
  if (Array.isArray(rawCommand) && rawCommand.length > 0) {
    const [first, ...rest] = rawCommand.map(String);
    return commandLineOf(first!, rest);
  }
  return undefined;
}

// The agent's own description of the tool call, which is untrusted: a `command` anywhere in it always
// counts as a command, whatever kind the agent claims.
function classifyToolCall(detail: unknown): Classified {
  const d = asRecord(detail);
  const declared = (Array.isArray(d.locations) ? d.locations : []).map((l) => asRecord(l).path);
  const paths = declared.filter((p): p is string => typeof p === 'string');
  // ACP locations are absolute. An empty, relative or non-string entry is not resolved against the
  // worktree (that would turn it into an inside path); it makes the whole request unplaceable.
  const placeable = declared.length > 0 && declared.every((p) => typeof p === 'string' && path.isAbsolute(p));

  const command = extractCommand(detail);
  if (command !== undefined || d.kind === 'execute') return { tool: 'terminal', command, paths };
  // Auto-allow needs absolute paths the core can check: with none, the agent's claim is unplaceable. `move` and
  // `delete` may touch paths (a destination) that `locations` does not list, so they always go to the user.
  if (placeable) {
    if (d.kind === 'read' || d.kind === 'search') return { tool: 'fs_read', paths };
    if (d.kind === 'edit') return { tool: 'fs_write', paths };
  }
  return { tool: 'other', paths };
}

export function createPermissionBroker(options: BrokerOptions): PermissionBroker {
  const { store, publisher, clock, asker, logger } = options;
  const resolveRules = (): Partial<PolicyRules> => {
    const dynamic = options.getRules ? options.getRules() : undefined;
    return {
      denyCommands: dynamic?.denyCommands ?? options.denyCommands,
      allowCommands: dynamic?.allowCommands ?? options.allowCommands,
      network: dynamic?.network ?? options.network,
      defaultMode: dynamic?.defaultMode ?? options.defaultMode,
    };
  };

  const taskAllowAlways = new Map<string, Set<string>>();
  type UserAnswer = { answer: string; client?: ClientRef };
  type ActiveQuestion = {
    options: PermissionOption[];
    resolve: (ans: string | UserAnswer) => void;
    timer?: NodeJS.Timeout;
  };
  const activeQuestions = new Map<string, ActiveQuestion>();

  type Pending = { ctx: RunPermissionContext; id: string; tool: string; detail: unknown };

  function recordPolicy(p: Pending, decision: Decided, reason: string): void {
    const now = clock.now();
    publisher.transact((append) => {
      store.permissions.insert({
        id: p.id,
        runId: p.ctx.runId,
        tool: p.tool,
        detail: { ...asRecord(p.detail), reason },
        decision,
        decidedBy: 'policy',
        createdAt: now,
        decidedAt: now,
      });
      // Nobody has to answer a policy decision, so only the outcome is published.
      append({
        taskId: p.ctx.taskId,
        runId: p.ctx.runId,
        type: 'permission.resolved',
        ts: now,
        payload: { requestId: p.id, tool: p.tool, detail: p.detail, decision, decidedBy: 'policy', reason },
      });
    });
  }

  /** Asks the user; the request is persisted and published before the answer arrives. */
  async function askUser(
    p: Pending,
    optionsList: PermissionOption[],
    signal: AbortSignal,
  ): Promise<{ option?: PermissionOption; decision: Decided; decidedBy: DecidedBy }> {
    const createdAt = clock.now();
    publisher.transact((append) => {
      store.permissions.insert({ id: p.id, runId: p.ctx.runId, tool: p.tool, detail: p.detail, createdAt });
      append({
        taskId: p.ctx.taskId,
        runId: p.ctx.runId,
        type: 'permission.requested',
        ts: createdAt,
        payload: { requestId: p.id, tool: p.tool, detail: p.detail, options: optionsList },
      });
    });

    let answer: string | undefined;
    let reason: string | undefined;

    const answerPromise = new Promise<string | UserAnswer>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const timeoutSec = options.askTimeoutSec ?? 120;
      if (timeoutSec > 0 && timeoutSec < Infinity) {
        timer = setTimeout(() => {
          resolve('__timeout__');
        }, timeoutSec * 1000);
      }
      activeQuestions.set(p.id, { options: optionsList, resolve, timer });

      if (asker) {
        asker(
          { id: p.id, runId: p.ctx.runId, taskId: p.ctx.taskId, tool: p.tool, detail: p.detail, options: optionsList },
          signal,
        )
          .then((ans) => resolve(ans))
          .catch((err) => {
            logger.warn('permission asker failed; denying', { requestId: p.id, error: String(err) });
            resolve('__asker_failed__');
          });
      }
    });

    const abortPromise = new Promise<'__aborted__'>((resolve) => {
      if (signal.aborted) resolve('__aborted__');
      else signal.addEventListener('abort', () => resolve('__aborted__'), { once: true });
    });

    const outcome = await Promise.race([answerPromise, abortPromise]);
    const active = activeQuestions.get(p.id);
    if (active?.timer) clearTimeout(active.timer);
    activeQuestions.delete(p.id);

    let option: PermissionOption | undefined;
    let decision: Decided;
    let decidedBy: DecidedBy;
    let client: ClientRef | undefined;

    if (outcome === '__aborted__') {
      reason = 'cancelled';
      decision = 'reject';
      decidedBy = 'policy';
    } else if (outcome === '__timeout__') {
      reason = 'timeout';
      decision = 'reject';
      decidedBy = 'timeout';
    } else if (outcome === '__asker_failed__') {
      reason = 'asker_failed';
      decision = 'reject';
      decidedBy = 'policy';
    } else {
      if (typeof outcome === 'object' && outcome !== null) {
        answer = outcome.answer;
        client = outcome.client;
      } else {
        answer = outcome;
      }
      if (answer === 'deny') {
        decision = 'reject';
        decidedBy = 'user';
      } else {
        option = optionsList.find((o) => o.optionId === answer);
        if (option) {
          decision = decisionOfKind(option.kind);
          decidedBy = 'user';
          if (option.kind === 'allow_always') {
            const cmd = extractCommand(p.detail);
            if (cmd) {
              let set = taskAllowAlways.get(p.ctx.taskId);
              if (!set) {
                set = new Set();
                taskAllowAlways.set(p.ctx.taskId, set);
              }
              set.add(normalizeCommandLine(canonicalizeAllowCommand(cmd)));
            }
          }
        } else {
          reason = 'unknown_option';
          decision = 'reject';
          decidedBy = 'policy';
        }
      }
    }

    const decidedAt = clock.now();
    const decidedByKind = decidedBy === 'user' ? (client?.clientKind ?? null) : null;
    const decidedByName = decidedBy === 'user' ? (client?.clientName ?? null) : null;
    publisher.transact((append) => {
      store.permissions.update(p.id, {
        decision,
        decidedBy,
        decidedByKind,
        decidedByName,
        decidedAt,
      });
      append({
        taskId: p.ctx.taskId,
        runId: p.ctx.runId,
        type: 'permission.resolved',
        ts: decidedAt,
        payload: {
          requestId: p.id,
          tool: p.tool,
          decision,
          decidedBy,
          ...(decidedByKind ? { clientKind: decidedByKind } : {}),
          ...(decidedByName ? { clientName: decidedByName } : {}),
          ...(reason ? { reason } : {}),
        },
      });
    });
    return { option, decision, decidedBy };
  }

  async function onTerminal(
    ctx: RunPermissionContext,
    req: Parameters<SessionHooks['onTerminal']>[0],
    signal: AbortSignal,
  ): Promise<PolicyVerdict> {
    const rules = resolveRules();
    const command = commandLineOf(req.command, req.args);
    const runMode = ctx.permissionMode ?? permissionModeOf(ctx.mode, rules.defaultMode);
    const { verdict, reason } = explain(
      { runMode, tool: 'terminal', command, paths: [req.cwd], worktree: ctx.worktree, env: req.env },
      rules,
      taskAllowAlways.get(ctx.taskId),
    );
    const detail = { command, cwd: req.cwd, env: req.env };
    const pending: Pending = { ctx, id: newId(), tool: 'terminal', detail };
    if (verdict === 'ask') {
      const { option } = await askUser(pending, TERMINAL_OPTIONS, signal);
      return option?.kind === 'allow_once' || option?.kind === 'allow_always' ? 'allow' : 'deny';
    }
    recordPolicy(pending, verdict === 'allow' ? 'allow_once' : 'reject', reason);
    return verdict;
  }

  function fsHook(ctx: RunPermissionContext, tool: 'fs_read' | 'fs_write'): (p: string) => PolicyVerdict {
    return (file) => {
      const rules = resolveRules();
      const runMode = ctx.permissionMode ?? permissionModeOf(ctx.mode, rules.defaultMode);
      const { verdict, reason } = explain(
        { runMode, tool, paths: [file], worktree: ctx.worktree },
        rules,
        taskAllowAlways.get(ctx.taskId),
      );
      // Auto-allowed in-worktree access is the bulk of traffic and carries no decision worth keeping.
      if (verdict !== 'allow')
        recordPolicy({ ctx, id: newId(), tool, detail: { path: file } }, 'reject', reason);
      return verdict === 'allow' ? 'allow' : 'deny';
    };
  }

  async function onPermission(
    ctx: RunPermissionContext,
    req: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    const rules = resolveRules();
    const classified = classifyToolCall(req.detail);
    const runMode = ctx.permissionMode ?? permissionModeOf(ctx.mode, rules.defaultMode);
    const { verdict, reason } = explain(
      { ...classified, runMode, worktree: ctx.worktree },
      rules,
      taskAllowAlways.get(ctx.taskId),
    );
    const pending: Pending = { ctx, id: req.id, tool: req.tool, detail: req.detail };
    const pick = (kinds: PermissionOption['kind'][]): PermissionOption | undefined =>
      kinds.map((k) => req.options.find((o) => o.kind === k)).find((o) => o !== undefined);
    const answerWith = (option: PermissionOption | undefined): PermissionDecision =>
      option ? { optionId: option.optionId } : { cancelled: true };

    if (verdict === 'ask') {
      const { option } = await askUser(pending, req.options, signal);
      if (option) {
        if (option.kind === 'allow_always') {
          const once = pick(['allow_once']);
          if (once) return { optionId: once.optionId };
          logger.warn('permission: no allow_once option, passing allow_always', { requestId: req.id });
        }
        return { optionId: option.optionId };
      }
      return signal.aborted ? { cancelled: true } : answerWith(pick(['reject_once', 'reject_always']));
    }
    if (verdict === 'allow') {
      const option = pick(['allow_once', 'allow_always']);
      if (option) {
        recordPolicy(pending, decisionOfKind(option.kind), reason);
        return { optionId: option.optionId };
      }
    }
    recordPolicy(pending, 'reject', verdict === 'allow' ? 'no_allow_option' : reason);
    return answerWith(pick(['reject_once', 'reject_always']));
  }

  function explainVerify(input: VerifyDecisionInput): VerifyDecision {
    const rules = resolveRules();
    const deny = [...(rules.denyCommands ?? DEFAULT_DENY_COMMANDS), ...(input.denyCommands ?? [])];
    const leafCommands = extractLeafCommands(input.command);
    const targets = leafCommands.length > 0 ? leafCommands : [input.command];
    if (targets.some((leaf) => deny.some((p) => matchesCommand(p, leaf)))) {
      return { verdict: 'deny', reason: 'deny_list' };
    }
    const allowTarget = canonicalizeAllowCommand(input.command);
    const command = normalizeCommandLine(allowTarget);
    if (input.source === 'plan' && input.autoApprovedPlan) {
      // Shell syntax first: a pattern such as `npm run *` would otherwise also cover `npm run x && rm …`.
      const allow = [...(rules.allowCommands ?? []), ...(input.allowCommands ?? [])];
      const listed = !hasShellSyntax(allowTarget) && allow.some((p) => matchesCommand(p, command));
      return listed
        ? { verdict: 'allow', reason: 'allow_list' }
        : { verdict: 'deny', reason: 'unapproved_plan_verify' };
    }
    return { verdict: 'allow', reason: input.source === 'plan' ? 'approved_plan' : 'approved_config' };
  }

  function decideVerify(input: VerifyDecisionInput): VerifyDecision {
    const verdict = explainVerify(input);
    const decision: Decided = verdict.verdict === 'deny' ? 'reject' : 'allow_once';
    const { reason } = verdict;
    const now = clock.now();
    publisher.transact((append) => {
      append({
        taskId: input.taskId,
        type: 'permission.resolved',
        ts: now,
        payload: {
          requestId: newId(),
          tool: 'verify',
          detail: { command: input.command, source: input.source },
          decision,
          decidedBy: 'policy',
          reason,
        },
      });
    });
    return verdict;
  }

  return {
    effectiveMode: (mode) => permissionModeOf(mode, resolveRules().defaultMode),
    decideVerify,
    respond(requestId: string, optionId: string, client?: ClientRef): boolean {
      const active = activeQuestions.get(requestId);
      if (!active) return false;
      if (active.timer) clearTimeout(active.timer);
      activeQuestions.delete(requestId);
      active.resolve({ answer: optionId, client });
      return true;
    },
    hooksFor(ctx) {
      const signal = ctx.signal ?? new AbortController().signal;
      return {
        onPermission: (req, signal) => onPermission(ctx, req, signal),
        onFsRead: fsHook(ctx, 'fs_read'),
        onFsWrite: fsHook(ctx, 'fs_write'),
        onTerminal: (req) => onTerminal(ctx, req, signal),
      };
    },
  };
}
