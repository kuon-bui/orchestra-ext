import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REVIEW_DECISIONS, RUN_KINDS } from '@orchestra/protocol';
import type { PlanForecast, ReviewDecision, TaskMode, TaskState } from '@orchestra/protocol';
import { connectOrSpawn } from '../rpc/client.ts';
import type { RpcClient } from '../rpc/client.ts';
import type { RawPins } from '../orchestrator/model-pins.ts';
import { newId } from '../util/ids.ts';
import type { CliIo } from './io.ts';
import { askPermissionOption, promptLine } from './prompt.ts';
import {
  formatDecisionPrompt,
  renderDiffStat,
  renderEvent,
  renderPlanTable,
  renderReviewSummary,
} from './render.ts';

export const RUN_USAGE = `Usage: orchestra run "<description>" [options]

Create a task, follow its events, and drive plan approval + final review.

Options:
  --repo <path>          Git repository (default: cwd)
  --title <text>         Task title (default: first line of description)
  --mode <step|auto>     Task mode (default: step)
  --planner <id>         Planner agent id
  --model <kind>=[<agent>:]<model>  Pin a model for a run kind (repeatable)
  --scope <dir>          Scope path (repeatable)
  --budget-usd <n>       Task budget in USD
  --yes                  Auto-approve plan and use default final decision (keep_branch)
  -h, --help             Show this help

Exit codes: 0 completed, 1 failed, 2 cancelled / usage error, 64 invalid model argument.
`;

export class ModelFlagError extends Error {
  readonly exitCode = 64;
  constructor(message: string) {
    super(message);
    this.name = 'ModelFlagError';
  }
}

const VALID_KINDS = [...RUN_KINDS, 'all'] as const;

export function parseModelFlag(values: string[], agentIds: readonly string[]): RawPins {
  const pins: RawPins = {};
  for (const value of values) {
    const eqIdx = value.indexOf('=');
    if (eqIdx === -1) {
      throw new ModelFlagError(`invalid --model format "${value}"; expected <kind>=[<agent>:]<model>`);
    }
    const kind = value.slice(0, eqIdx);
    const rest = value.slice(eqIdx + 1);
    if (!VALID_KINDS.includes(kind as (typeof VALID_KINDS)[number])) {
      throw new ModelFlagError(
        `unknown model kind "${kind}"; valid kinds are ${VALID_KINDS.join(', ')}`,
      );
    }
    if (pins[kind as keyof RawPins] !== undefined) {
      throw new ModelFlagError(`duplicate model pin for "${kind}"`);
    }
    if (!rest) {
      throw new ModelFlagError(`invalid --model format "${value}"; model cannot be empty`);
    }
    let agent: string | undefined;
    let model = rest;
    const colonIdx = rest.indexOf(':');
    if (colonIdx !== -1) {
      const candidate = rest.slice(0, colonIdx);
      if (agentIds.includes(candidate)) {
        agent = candidate;
        model = rest.slice(colonIdx + 1);
      }
    }
    pins[kind as keyof RawPins] = agent !== undefined ? { agent, model } : { model };
  }
  return pins;
}

class UsageError extends Error {}

type RunArgs = {
  description: string;
  repo: string;
  title: string;
  mode: TaskMode;
  planner?: string;
  scope: string[];
  budgetUsd?: number;
  yes: boolean;
  model?: string[];
};

function parseRunArgs(argv: string[]): RunArgs | 'help' {
  let values: Record<string, string | boolean | string[] | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        title: { type: 'string' },
        mode: { type: 'string' },
        planner: { type: 'string' },
        model: { type: 'string', multiple: true },
        scope: { type: 'string', multiple: true },
        'budget-usd': { type: 'string' },
        yes: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (values.help) return 'help';
  const description = positionals[0];
  if (!description) throw new UsageError('description is required');
  const mode = (values.mode as string | undefined) ?? 'step';
  if (mode !== 'step' && mode !== 'auto') throw new UsageError('--mode must be step or auto');
  let budgetUsd: number | undefined;
  if (values['budget-usd'] !== undefined) {
    budgetUsd = Number(values['budget-usd']);
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
      throw new UsageError('--budget-usd must be a positive number');
    }
  }
  const title =
    (values.title as string | undefined) ??
      description.split(/\r?\n/, 1)[0]?.slice(0, 80) ??
    'untitled';
  return {
    description,
    repo: (values.repo as string | undefined) ?? process.cwd(),
    title,
    mode,
    planner: values.planner as string | undefined,
    scope: (values.scope as string[] | undefined) ?? [],
    budgetUsd,
    yes: values.yes === true,
    model: values.model as string[] | undefined,
  };
}

const TERMINAL: ReadonlySet<TaskState> = new Set(['completed', 'failed', 'cancelled']);

async function editPlanJson(planBody: unknown): Promise<unknown | undefined> {
  const editor = process.env.VISUAL ?? process.env.EDITOR;
  if (!editor) return undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orchestra-plan-'));
  const file = path.join(dir, 'plan.json');
  try {
    writeFileSync(file, `${JSON.stringify(planBody, null, 2)}\n`, 'utf8');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`editor exited ${code}`))));
    });
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function approvePlanFlow(
  client: RpcClient,
  taskId: string,
  io: CliIo,
  yes: boolean,
  mode: TaskMode,
  signal?: AbortSignal,
): Promise<void> {
  if (yes || mode === 'auto') {
    // Auto mode already approved inside the planner; --yes approves the latest proposed plan.
    const detail = await client.call('task.get', { taskId });
    const proposed = detail.plans.filter((p) => p.status === 'proposed').at(-1);
    if (proposed) await client.call('plan.approve', { taskId, version: proposed.version });
    return;
  }

  if (!io.stdin.isTTY) {
    io.stderr.write('orchestra run: stdin is not a terminal; --yes is required to approve in step mode\n');
    await client.call('task.cancel', { taskId });
    return;
  }

  for (;;) {
    if (signal?.aborted) return;
    const detail = await client.call('task.get', { taskId });
    if (detail.task.state !== 'awaiting_plan_approval') return;
    const proposed = detail.plans.filter((p) => p.status === 'proposed').at(-1);
    if (!proposed) return;
    let forecast: PlanForecast[] | undefined;
    try {
      forecast = await client.call('plan.forecast', { taskId, version: proposed.version });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr.write(`orchestra run: plan forecast unavailable: ${msg}\n`);
    }
    for (const line of renderPlanTable(proposed.body, forecast)) io.stdout.write(`${line}\n`);
    const answer = (
      await promptLine(
        { input: io.stdin, output: io.stdout },
        'approve plan? [y]es / [e]dit / [n]o (default y): ',
        signal,
      )
    )
      .trim()
      .toLowerCase();
    if (signal?.aborted) return;
    if (answer === 'n' || answer === 'no') {
      await client.call('task.cancel', { taskId });
      return;
    }
    if (answer === 'e' || answer === 'edit') {
      const edited = await editPlanJson(proposed.body);
      if (edited === undefined) {
        io.stderr.write('orchestra run: no $EDITOR/$VISUAL set; cannot edit plan\n');
        continue;
      }
      try {
        await client.call('plan.update', {
          taskId,
          baseVersion: proposed.version,
          body: edited as typeof proposed.body,
        });
      } catch (err) {
        io.stderr.write(`orchestra run: failed to update plan: ${(err as Error).message}\n`);
      }
      continue;
    }
    await client.call('plan.approve', { taskId, version: proposed.version });
    return;
  }
}

export async function decideReviewFlow(
  client: RpcClient,
  taskId: string,
  io: CliIo,
  yes: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const detail = await client.call('task.get', { taskId });
  if (detail.task.state !== 'awaiting_user_review') return;

  const diffs = await client.call('diff.list', { taskId });
  for (const line of renderDiffStat(diffs)) io.stdout.write(`${line}\n`);
  for (const line of renderReviewSummary(detail)) io.stdout.write(`${line}\n`);

  let decision: ReviewDecision = 'keep_branch';
  if (!yes) {
    if (!io.stdin.isTTY) {
      io.stderr.write('orchestra run: stdin is not a terminal; defaulting review to keep_branch\n');
    } else {
      for (;;) {
        if (signal?.aborted) return;
        const raw = (
          await promptLine(
            { input: io.stdin, output: io.stdout },
            formatDecisionPrompt('keep_branch'),
            signal,
          )
        )
          .trim()
          .toLowerCase();
        if (signal?.aborted) return;
        if (!raw) {
          decision = 'keep_branch';
          break;
        }
        if ((REVIEW_DECISIONS as readonly string[]).includes(raw)) {
          decision = raw as ReviewDecision;
          break;
        }
        io.stderr.write(
          `orchestra run: invalid choice '${raw}'. Options: ${REVIEW_DECISIONS.join(', ')}\n`,
        );
      }
    }
  }
  let feedback: string | undefined;
  if (decision === 'request_changes') {
    if (yes) {
      feedback = '';
    } else if (io.stdin.isTTY) {
      feedback = (
        await promptLine(
          { input: io.stdin, output: io.stdout },
          'changes requested: what should be changed? ',
          signal,
        )
      ).trim();
      if (signal?.aborted) return;
    }
  }
  await client.call('review.decide', { taskId, decision, feedback });
}

export async function runRun(argv: string[], io: CliIo): Promise<number> {
  let args: RunArgs | 'help';
  try {
    args = parseRunArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(`orchestra run: ${e.message}\n\n${RUN_USAGE}`);
    return 2;
  }
  if (args === 'help') {
    io.stdout.write(RUN_USAGE);
    return 0;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(args.repo));
  } catch (e) {
    io.stderr.write(`orchestra run: cannot resolve repo ${args.repo}: ${(e as Error).message}\n`);
    return 1;
  }

  let client: RpcClient;
  try {
    client = await connectOrSpawn(repoPath, { clientName: 'cli-run', timeoutMs: 30_000 });
  } catch (e) {
    io.stderr.write(`orchestra run: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }

  const say = (line: string) => void io.stdout.write(`${line}\n`);
  let exitCode = 1;
  let handledPlan = false;
  // In-flight guard (not one-shot): request_changes returns to awaiting_user_review later.
  let reviewInFlight = false;
  const promptAbort = new AbortController();
  let settled: (state: TaskState) => void;
  let settleOnce = false;
  const done = new Promise<TaskState>((resolve) => {
    settled = (state) => {
      if (settleOnce) return;
      settleOnce = true;
      promptAbort.abort();
      resolve(state);
    };
  });

  const startReviewFlow = (taskId: string): void => {
    if (reviewInFlight) return;
    reviewInFlight = true;
    void decideReviewFlow(client, taskId, io, args.yes, promptAbort.signal)
      .catch((err) => {
        io.stderr.write(`orchestra run: review flow failed: ${(err as Error).message}\n`);
        settled('failed');
      })
      .finally(() => {
        reviewInFlight = false;
      });
  };

  const unsubClose = client.onClose((code, reason) => {
    if (!settleOnce) {
      io.stderr.write(
        `orchestra run: core connection closed unexpectedly (${code}: ${reason || 'no reason'})\n`,
      );
      settled('failed');
    }
  });

  const unsub = client.onEvent((ev) => {
    for (const line of renderEvent(ev)) say(line);

    if (ev.type === 'permission.requested') {
      const payload = (ev.payload ?? {}) as {
        requestId?: string;
        tool?: string;
        detail?: unknown;
        options?: { optionId: string; name: string; kind: string }[];
      };
      void (async () => {
        try {
          const optionId = await askPermissionOption(
            { input: io.stdin, output: io.stdout },
            {
              tool: String(payload.tool ?? 'tool'),
              detail: payload.detail,
              options: (payload.options ?? []) as Parameters<typeof askPermissionOption>[1]['options'],
            },
            promptAbort.signal,
          );
          if (payload.requestId) {
            await client.call('permission.respond', { requestId: payload.requestId, optionId });
          }
        } catch (err) {
          io.stderr.write(`orchestra run: permission respond failed: ${(err as Error).message}\n`);
        }
      })();
    }

    if (ev.type === 'task.state_changed') {
      const to = String((ev.payload as { to?: string } | undefined)?.to ?? '');
      if (to === 'awaiting_plan_approval' && !handledPlan) {
        handledPlan = true;
        // Auto mode: planner already calls plan.approve; CLI must not race it.
        if (args.mode !== 'auto') {
          void approvePlanFlow(client, String(ev.taskId), io, args.yes, args.mode, promptAbort.signal).catch((err) => {
            io.stderr.write(`orchestra run: plan flow failed: ${(err as Error).message}\n`);
          });
        }
      }
      if (to === 'awaiting_user_review') {
        startReviewFlow(String(ev.taskId));
      }
      if (TERMINAL.has(to as TaskState)) settled(to as TaskState);
    }
  });

  try {
    if (!io.stdin.isTTY && !args.yes && args.mode !== 'auto') {
      io.stderr.write(
        'orchestra run: stdin is not a terminal; cannot prompt for plan approval (use --yes or --mode auto)\n',
      );
      return 2;
    }

    let models: RawPins | undefined;
    if (args.model && args.model.length > 0) {
      try {
        const agentList = (await client.call('agents.list', {})) as Array<{ id: string }>;
        const agentIds = agentList.map((a) => a.id);
        models = parseModelFlag(args.model, agentIds);
      } catch (e) {
        if (e instanceof ModelFlagError) {
          io.stderr.write(`orchestra run: ${e.message}\n`);
          return e.exitCode;
        }
        throw e;
      }
    }

    const { taskId } = await client.call('task.create', {
      title: args.title,
      description: args.description,
      mode: args.mode,
      scope: args.scope.length > 0 ? args.scope : undefined,
      budget: args.budgetUsd !== undefined ? { maxUsd: args.budgetUsd } : undefined,
      plannerAgent: args.planner,
      models,
      clientRequestId: newId(),
    });
    say(`task ${taskId}`);
    // Catch-up from seq 0 so lines between create and subscribe are not dropped.
    await client.subscribeEvents(taskId, 0);

    // Race: task may already be past plan approval (auto) before we subscribed.
    const detail = await client.call('task.get', { taskId });
    if (detail.task.state === 'awaiting_plan_approval' && !handledPlan) {
      handledPlan = true;
      if (args.mode !== 'auto') await approvePlanFlow(client, taskId, io, args.yes, args.mode, promptAbort.signal);
    }
    if (detail.task.state === 'awaiting_user_review') {
      if (!reviewInFlight) {
        reviewInFlight = true;
        try {
          await decideReviewFlow(client, taskId, io, args.yes, promptAbort.signal);
        } catch (err) {
          io.stderr.write(`orchestra run: review flow failed: ${(err as Error).message}\n`);
          settled!('failed');
        } finally {
          reviewInFlight = false;
        }
      }
    }
    if (TERMINAL.has(detail.task.state)) settled!(detail.task.state);

    const finalState = await done;
    exitCode = finalState === 'completed' ? 0 : finalState === 'cancelled' ? 2 : 1;
    say(`task ${finalState}`);
  } catch (e) {
    io.stderr.write(`orchestra run: ${e instanceof Error ? e.message : String(e)}\n`);
    exitCode = 1;
  } finally {
    unsubClose();
    unsub();
    await client.close().catch(() => {});
  }
  return exitCode;
}
