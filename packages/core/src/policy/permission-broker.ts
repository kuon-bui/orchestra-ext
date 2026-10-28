import path from 'node:path';
import type { PermissionOption, SessionMode } from '@orchestra/protocol';
import type { PermissionDecision, PermissionRequest, PolicyVerdict, SessionHooks } from '../agents/types.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { PermissionRequestRecord, Repos } from '../store/repos.ts';
import type { Clock } from '../util/clock.ts';
import { newId } from '../util/ids.ts';
import type { Logger } from '../util/log.ts';
import { ensureInside } from '../util/path-guard.ts';
import { commandLineOf, hasShellSyntax, matchesCommand, normalizeCommandLine } from './command-match.ts';

/** `allow_listed` (spec §13) arrives with the config-driven modes. */
export type PermissionMode = 'read_only' | 'ask';
export type ToolKind = 'fs_read' | 'fs_write' | 'terminal' | 'other';
export type Verdict = 'allow' | 'deny' | 'ask';
export type DecisionReason =
  | 'deny_list'
  | 'outside_worktree'
  | 'read_only'
  | 'allow_list'
  | 'in_worktree'
  | 'sensitive_env'
  | 'needs_user';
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
};

// Spec §13: push, recursive delete and network download are never allowed.
export const DEFAULT_DENY_COMMANDS = ['git push *', 'rm -rf *', 'curl *', 'wget *'];

// Variables that change which binary runs or how it behaves, so a command allowed by name is no
// longer the command that was approved. Matched case-insensitively (Windows env names are).
const SENSITIVE_ENV =
  /^(?:PATH|PATHEXT|NODE_OPTIONS|NODE_PATH|COMSPEC|SHELL|BASH_ENV|ENV|GIT_.*|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*)$/i;

export function hasSensitiveEnv(env: Record<string, string> | undefined): boolean {
  return env !== undefined && Object.keys(env).some((key) => SENSITIVE_ENV.test(key));
}

export function permissionModeOf(mode: SessionMode): PermissionMode {
  return mode === 'read_only' ? 'read_only' : 'ask';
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
 * Order follows spec §13: deny list, worktree boundary, run mode, allow list, then the user.
 * Reads and writes inside the worktree need no question (spec §13 mode table).
 */
export function explain(input: DecideInput, rules: Partial<PolicyRules> = {}): Decision {
  const { runMode, tool, command, paths = [], worktree, env } = input;
  const deny = (reason: DecisionReason): Decision => ({ verdict: 'deny', reason });

  if (
    command !== undefined &&
    (rules.denyCommands ?? DEFAULT_DENY_COMMANDS).some((p) => matchesCommand(p, command))
  ) {
    return deny('deny_list');
  }
  if (!allInside(worktree, paths)) return deny('outside_worktree');

  switch (tool) {
    case 'fs_read':
      return { verdict: 'allow', reason: 'in_worktree' };
    case 'fs_write':
      return runMode === 'read_only' ? deny('read_only') : { verdict: 'allow', reason: 'in_worktree' };
    case 'terminal': {
      if (runMode === 'read_only') return deny('read_only');
      const listed =
        command !== undefined && (rules.allowCommands ?? []).some((p) => matchesCommand(p, command));
      if (!listed) return { verdict: 'ask', reason: 'needs_user' };
      // An approved command name says nothing about what a replaced PATH or NODE_OPTIONS would run.
      return hasSensitiveEnv(env)
        ? { verdict: 'ask', reason: 'sensitive_env' }
        : { verdict: 'allow', reason: 'allow_list' };
    }
    case 'other':
      return runMode === 'read_only' ? deny('read_only') : { verdict: 'ask', reason: 'needs_user' };
  }
}

export function decide(input: DecideInput, rules: Partial<PolicyRules> = {}): Verdict {
  return explain(input, rules).verdict;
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
  asker: Asker;
  logger: Logger;
};

export type RunPermissionContext = {
  runId: string;
  taskId: string;
  mode: SessionMode;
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
};

type Decided = NonNullable<PermissionRequestRecord['decision']>;
type DecidedBy = NonNullable<PermissionRequestRecord['decidedBy']>;

const TERMINAL_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

const decisionOfKind = (kind: PermissionOption['kind']): Decided =>
  kind.startsWith('allow') ? (kind as Decided) : 'reject';

type Classified = { tool: ToolKind; command?: string; paths: string[] };

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

// The agent's own description of the tool call, which is untrusted: a `command` anywhere in it always
// counts as a command, whatever kind the agent claims.
function classifyToolCall(detail: unknown): Classified {
  const d = asRecord(detail);
  const raw = asRecord(d.rawInput);
  const declared = (Array.isArray(d.locations) ? d.locations : []).map((l) => asRecord(l).path);
  const paths = declared.filter((p): p is string => typeof p === 'string');
  // ACP locations are absolute. An empty, relative or non-string entry is not resolved against the
  // worktree (that would turn it into an inside path); it makes the whole request unplaceable.
  const placeable = declared.length > 0 && declared.every((p) => typeof p === 'string' && path.isAbsolute(p));

  let command: string | undefined;
  const rawCommand = raw.command;
  const rawArgs = Array.isArray(raw.args) ? raw.args.map(String) : undefined;
  if (typeof rawCommand === 'string') {
    command = rawArgs ? commandLineOf(rawCommand, rawArgs) : normalizeCommandLine(rawCommand);
  } else if (Array.isArray(rawCommand) && rawCommand.length > 0) {
    const [first, ...rest] = rawCommand.map(String);
    command = commandLineOf(first!, rest);
  }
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
  const rules: Partial<PolicyRules> = {
    denyCommands: options.denyCommands,
    allowCommands: options.allowCommands,
  };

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
    options: PermissionOption[],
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
        payload: { requestId: p.id, tool: p.tool, detail: p.detail, options },
      });
    });

    let answer: string | undefined;
    let reason: string | undefined;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      answer = await Promise.race([
        asker(
          { id: p.id, runId: p.ctx.runId, taskId: p.ctx.taskId, tool: p.tool, detail: p.detail, options },
          signal,
        ),
        aborted,
      ]);
      if (answer === undefined) reason = 'cancelled';
    } catch (error) {
      logger.warn('permission asker failed; denying', { requestId: p.id, error: String(error) });
      reason = 'asker_failed';
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }

    let option: PermissionOption | undefined;
    if (answer !== undefined && answer !== 'deny') {
      option = options.find((o) => o.optionId === answer);
      if (!option) reason = 'unknown_option';
    }
    const decision: Decided = option ? decisionOfKind(option.kind) : 'reject';
    // A user who clicked deny (or picked an option) decided; anything else the core decided for them.
    const decidedBy: DecidedBy = answer !== undefined && reason === undefined ? 'user' : 'policy';

    const decidedAt = clock.now();
    publisher.transact((append) => {
      store.permissions.update(p.id, { decision, decidedBy, decidedAt });
      append({
        taskId: p.ctx.taskId,
        runId: p.ctx.runId,
        type: 'permission.resolved',
        ts: decidedAt,
        payload: { requestId: p.id, tool: p.tool, decision, decidedBy, ...(reason ? { reason } : {}) },
      });
    });
    return { option, decision, decidedBy };
  }

  async function onTerminal(
    ctx: RunPermissionContext,
    req: Parameters<SessionHooks['onTerminal']>[0],
    signal: AbortSignal,
  ): Promise<PolicyVerdict> {
    const command = commandLineOf(req.command, req.args);
    const runMode = permissionModeOf(ctx.mode);
    const { verdict, reason } = explain(
      { runMode, tool: 'terminal', command, paths: [req.cwd], worktree: ctx.worktree, env: req.env },
      rules,
    );
    const detail = { command, cwd: req.cwd, env: req.env };
    const pending: Pending = { ctx, id: newId(), tool: 'terminal', detail };
    if (verdict === 'ask') {
      const { option } = await askUser(pending, TERMINAL_OPTIONS, signal);
      return option?.kind === 'allow_once' ? 'allow' : 'deny';
    }
    recordPolicy(pending, verdict === 'allow' ? 'allow_once' : 'reject', reason);
    return verdict;
  }

  function fsHook(ctx: RunPermissionContext, tool: 'fs_read' | 'fs_write'): (p: string) => PolicyVerdict {
    return (file) => {
      const { verdict, reason } = explain(
        { runMode: permissionModeOf(ctx.mode), tool, paths: [file], worktree: ctx.worktree },
        rules,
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
    const classified = classifyToolCall(req.detail);
    const { verdict, reason } = explain(
      { ...classified, runMode: permissionModeOf(ctx.mode), worktree: ctx.worktree },
      rules,
    );
    const pending: Pending = { ctx, id: req.id, tool: req.tool, detail: req.detail };
    const pick = (kinds: PermissionOption['kind'][]): PermissionOption | undefined =>
      kinds.map((k) => req.options.find((o) => o.kind === k)).find((o) => o !== undefined);
    const answerWith = (option: PermissionOption | undefined): PermissionDecision =>
      option ? { optionId: option.optionId } : { cancelled: true };

    if (verdict === 'ask') {
      const { option } = await askUser(pending, req.options, signal);
      if (option) return { optionId: option.optionId };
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
    const command = normalizeCommandLine(input.command);
    const deny = [...(rules.denyCommands ?? DEFAULT_DENY_COMMANDS), ...(input.denyCommands ?? [])];
    if (deny.some((p) => matchesCommand(p, command))) return { verdict: 'deny', reason: 'deny_list' };
    if (input.source === 'plan' && input.autoApprovedPlan) {
      // Shell syntax first: a pattern such as `npm run *` would otherwise also cover `npm run x && rm …`.
      const allow = [...(rules.allowCommands ?? []), ...(input.allowCommands ?? [])];
      const listed = !hasShellSyntax(input.command) && allow.some((p) => matchesCommand(p, command));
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
    decideVerify,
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
