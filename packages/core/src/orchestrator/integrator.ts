import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCodes, OrchestraError } from '@orchestra/protocol';
import type { ModelSource, SubtaskRecord, TaskIntegration, TaskRecord } from '@orchestra/protocol';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { newId } from '../util/ids.ts';
import { createKeyedMutex } from '../util/mutex.ts';
import { TASK_FILE, buildTaskFile } from './context-builder.ts';
import type { EngineModules, Integrator, MergeOutcome } from './engine.ts';
import { classifyFailure, nextStep, NO_RETRIES, RATE_LIMIT_DELAYS_MS, unavailableDetail } from './failure-policy.ts';
import { buildPrompt } from './prompts.ts';
import { RESULT_FILE } from './result-extractor.ts';
import { runTimeouts } from './run-manager.ts';
import type { RunHandle } from './run-manager.ts';
import type { RunOutcome } from './run-outcome.ts';
import { TERMINAL_TASK_STATES } from './state-machine.ts';
import { createVerifyRunner } from './verify-runner.ts';
import type { RunVerifyCommand } from './verify-runner.ts';

export const INTEGRATION_KEY = 'integration';
export const UNTRUSTED_VERIFY_HINT =
  'The repo config (.orchestra/orchestra.config.json) lists verify commands that are not trusted yet: ' +
  'review them, then trust them with `orchestra trust --repo <repo>`.';
export const UNAPPROVED_PLAN_VERIFY_HINT =
  'The plan proposed verify commands while the task was running in auto mode: ' +
  'review them and add permitted commands to `permissions.allowCommands`, or run the task in step mode.';

const DEFAULT_MAX_INTEGRATION_FIXES = DEFAULT_CONFIG.orchestration?.maxIntegrationFixes ?? 2;
const DEFAULT_RUN_HARD_TIMEOUT_SEC = DEFAULT_CONFIG.limits?.runHardTimeoutSec ?? 1800;

export type IntegratorOptions = {
  /** Runs one verify command; tests may stand in for the real process runner. */
  runVerify?: RunVerifyCommand;
};

type Failure = { command: string; exitCode: number | null; logPath: string; tail: string; timedOut: boolean };

type Attempt =
  | { kind: 'passed' }
  | { kind: 'failed'; failure: Failure }
  | { kind: 'denied'; command: string }
  | { kind: 'unapproved'; command: string }
  | { kind: 'untrusted' }
  /** The task left `integrating` while a command ran. */
  | { kind: 'stopped' };

type VerifySource = { kind: 'untrusted' } | { kind: 'commands'; commands: string[]; from: 'config' | 'plan' };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isInvalidState = (error: unknown) =>
  error instanceof OrchestraError && error.code === ErrorCodes.InvalidState;

/**
 * Spec section 8, steps "Gộp subtask" and "Tích hợp": merges approved subtasks `--no-ff` into the
 * integration branch in the task's integration worktree, and once every subtask is merged or skipped runs
 * the verify commands there, with `integrate_fix` runs for an implementer in between, until the task waits
 * for the user (`awaiting_user_review`). Merge conflicts go back to the Engine, which owns the fix runs of
 * subtasks; readying dependents and ticking the scheduler after a merge is the Engine's job too.
 *
 * The number of integrate_fix runs of an integration lives in memory: after a pause or a core restart the
 * integration starts counting again.
 */
class DefaultIntegrator implements Integrator {
  private readonly modules: EngineModules;
  private readonly runVerify: RunVerifyCommand;
  /** Serialises everything that touches a task's integration worktree. */
  private readonly worktreeMutex = createKeyedMutex();
  private readonly integrating = new Set<string>();
  /** Tasks asked to integrate while their integration was still winding down. */
  private readonly again = new Set<string>();

  constructor(modules: EngineModules, options: IntegratorOptions) {
    this.modules = modules;
    this.runVerify = options.runVerify ?? createVerifyRunner();
  }

  mergeSubtask(subtaskId: string): Promise<MergeOutcome> {
    const { taskId } = this.subtask(subtaskId);
    return this.worktreeMutex.run(taskId, () => this.merge(subtaskId));
  }

  private async merge(subtaskId: string): Promise<MergeOutcome> {
    const { taskService, workspace, logger } = this.modules;
    const subtask = this.subtask(subtaskId);
    const { task } = taskService.getTask(subtask.taskId);
    if (subtask.state !== 'approved' || task.state !== 'running') return { kind: 'skipped' };
    if (!subtask.branch) throw new Error(`subtask ${subtaskId} has no branch to merge`);

    const check = await workspace.checkMerge(task.integrationBranch, subtask.branch);
    if (!check.clean) {
      logger.info('integrator: merge conflict', { subtaskId, conflicts: check.conflicts });
      return { kind: 'conflict', conflicts: check.conflicts };
    }
    const worktree = await this.worktreeOf(task);
    const commit = await workspace.mergeNoFf(
      worktree,
      subtask.branch,
      `[orchestra] merge ${subtask.key}: ${subtask.title}`,
    );
    try {
      // Not tied to `running`: the branch is merged now, whatever the task did meanwhile.
      await taskService.transitionSubtask(subtaskId, 'merged', 'merged into the integration branch', {
        commit,
        integrationBranch: task.integrationBranch,
      });
    } catch (error) {
      if (!isInvalidState(error)) throw error;
      logger.warn('integrator: subtask moved while it was merged', { subtaskId, error: messageOf(error) });
    }
    return { kind: 'merged', commit };
  }

  async integrate(taskId: string): Promise<void> {
    if (this.integrating.has(taskId)) {
      this.again.add(taskId);
      return;
    }
    this.integrating.add(taskId);
    try {
      await this.integrateOnce(taskId);
    } finally {
      this.integrating.delete(taskId);
    }
    if (this.again.delete(taskId)) await this.integrate(taskId);
  }

  private async integrateOnce(taskId: string): Promise<void> {
    const { taskService } = this.modules;
    const detail = taskService.getTask(taskId);
    if (detail.task.state === 'running') {
      // Spec section 7: a failed, blocked or cancelled subtask keeps the task running until the user acts.
      if (
        detail.subtasks.length === 0 ||
        detail.subtasks.some((s) => s.state !== 'merged' && s.state !== 'skipped')
      ) {
        return;
      }
      try {
        await taskService.startIntegration(taskId);
      } catch (error) {
        if (isInvalidState(error)) return;
        throw error;
      }
    } else if (detail.task.state !== 'integrating') {
      return;
    }
    try {
      await this.verifyLoop(taskId);
    } catch (error) {
      await this.failStranded(taskId, error);
    }
  }

  /** Verify, and while it fails and fixes are left, an integrate_fix run and verify again. */
  private async verifyLoop(taskId: string): Promise<void> {
    const { config, guardMainRepo } = this.modules;
    const maxFixes = config().orchestration?.maxIntegrationFixes ?? DEFAULT_MAX_INTEGRATION_FIXES;
    let fixes = 0;
    // Names the logs of this integration apart from those of earlier ones (a pause starts a new one).
    const integrationId = newId();
    for (let attempt = 1; ; attempt++) {
      const { task } = this.modules.taskService.getTask(taskId);
      if (task.state !== 'integrating') return;
      const worktree = await this.worktreeMutex.run(taskId, () => this.worktreeOf(task));
      const result = await this.verify(taskId, worktree, integrationId, attempt);
      if (result.kind === 'stopped') return;
      // The commands ran in the integration worktree, but nothing they ran may touch the main repo.
      if (!(await guardMainRepo(taskId))) return;
      switch (result.kind) {
        case 'passed':
          await this.finish(taskId, {}, 'verification passed', {
            attempts: attempt,
            integrationFixes: fixes,
          });
          return;
        case 'untrusted':
          await this.finish(taskId, { verifyBlocked: 'untrusted_verify' }, 'untrusted_verify', {
            hint: UNTRUSTED_VERIFY_HINT,
          });
          return;
        case 'denied':
          await this.finish(
            taskId,
            { verifyBlocked: 'denied_command' },
            `denied_command: ${result.command}`,
            {
              command: result.command,
            },
          );
          return;
        case 'unapproved':
          await this.finish(
            taskId,
            { verifyBlocked: 'unapproved_plan_verify' },
            `unapproved_plan_verify: ${result.command}`,
            {
              command: result.command,
              hint: UNAPPROVED_PLAN_VERIFY_HINT,
            },
          );
          return;
        case 'failed': {
          const { command, exitCode, logPath } = result.failure;
          if (fixes >= maxFixes) {
            await this.finish(taskId, { verifyFailed: true }, 'verify_failed', {
              command,
              exitCode,
              logPath,
              integrationFixes: fixes,
            });
            return;
          }
          fixes++;
          if (!(await this.integrateFix(taskId, worktree, result.failure, fixes))) return;
        }
      }
    }
  }

  /** One verify attempt: the commands in order, stopping at the first that fails. */
  private async verify(
    taskId: string,
    worktree: string,
    integrationId: string,
    attempt: number,
  ): Promise<Attempt> {
    const { broker, config, signalWhile, workspace, taskService } = this.modules;
    const source = this.verifySource(taskId);
    if (source.kind === 'untrusted') {
      this.publish(taskId, { scope: 'attempt', ok: false, attempt, reason: 'untrusted_verify' });
      return { kind: 'untrusted' };
    }
    const { commands, from } = source;
    const signal = signalWhile(taskId, 'integrating');
    const timeoutMs = (config().limits?.runHardTimeoutSec ?? DEFAULT_RUN_HARD_TIMEOUT_SEC) * 1000;
    const summary = (ok: boolean, extra: Record<string, unknown> = {}) =>
      this.publish(taskId, { scope: 'attempt', ok, attempt, source: from, commands, ...extra });

    // Every command is decided before any runs, so a refused one never follows a half-run list.
    const permissions = config().permissions;
    const autoApprovedPlan = taskService.getTask(taskId).task.mode === 'auto';
    for (const command of commands) {
      const decision = broker.decideVerify({
        taskId,
        command,
        source: from,
        denyCommands: permissions?.denyCommands,
        allowCommands: permissions?.allowCommands,
        autoApprovedPlan,
      });
      if (decision.verdict === 'allow') continue;
      const reason = decision.reason === 'deny_list' ? 'denied_command' : 'unapproved_plan_verify';
      this.publish(taskId, { scope: 'command', ok: false, attempt, command, exitCode: null, reason });
      summary(false, { failed: command, reason });
      return reason === 'denied_command' ? { kind: 'denied', command } : { kind: 'unapproved', command };
    }

    for (const [index, command] of commands.entries()) {
      if (signal.aborted) return { kind: 'stopped' };
      const logPath = path.join(
        workspace.dataDir,
        'logs',
        taskId,
        `verify-${integrationId}-${attempt}-${index + 1}.log`,
      );
      const result = await this.runVerify({ command, cwd: worktree, logPath, timeoutMs, signal });
      if (result.cancelled || signal.aborted) return { kind: 'stopped' };
      this.publish(taskId, {
        scope: 'command',
        ok: result.ok,
        attempt,
        command,
        exitCode: result.exitCode,
        logPath,
        ...(result.timedOut ? { timedOut: true } : {}),
      });
      if (!result.ok) {
        summary(false, { failed: command });
        return {
          kind: 'failed',
          failure: {
            command,
            exitCode: result.exitCode,
            logPath,
            tail: result.tail,
            timedOut: result.timedOut,
          },
        };
      }
    }
    summary(true);
    return { kind: 'passed' };
  }

  /**
   * The verify commands (spec section 12): the config's when it lists any, unless they come from the repo
   * config and are not trusted yet; otherwise the approved plan's.
   */
  private verifySource(taskId: string): VerifySource {
    const loaded = this.modules.loadedConfig();
    const configured = loaded.config.verify ?? [];
    if (configured.length > 0) {
      return loaded.untrustedVerify
        ? { kind: 'untrusted' }
        : { kind: 'commands', commands: configured, from: 'config' };
    }
    const plan = this.modules.taskService
      .getTask(taskId)
      .plans.filter((p) => p.status === 'approved')
      .at(-1);
    return { kind: 'commands', commands: plan?.body.verify ?? [], from: 'plan' };
  }

  /**
   * Spec section 13, "Kiểm thử tích hợp lỗi": the task goes back to `running` for an `integrate_fix` run of an
   * implementer in the integration worktree, whose changes are committed; then `integrating` again. Returns
   * whether verification should run again.
   */
  private async integrateFix(
    taskId: string,
    worktree: string,
    failure: Failure,
    round: number,
  ): Promise<boolean> {
    const { taskService, scheduler, registry, acquireSlot, logger } = this.modules;
    const detail = taskService.getTask(taskId);
    const agentId = scheduler.pickImplementer({ agentId: detail.task.models?.integrate_fix?.agent });
    if (agentId === undefined) {
      await this.finish(taskId, { verifyFailed: true }, 'verify_failed: no implementer for integrate_fix', {
        command: failure.command,
        logPath: failure.logPath,
      });
      return false;
    }
    try {
      await taskService.transitionTask(
        taskId,
        'running',
        `verification failed; integrate_fix ${round}`,
        { command: failure.command, exitCode: failure.exitCode, logPath: failure.logPath, agentId, round },
        { from: 'integrating' },
      );
    } catch (error) {
      if (isInvalidState(error)) return false;
      throw error;
    }
    if (!(await acquireSlot(agentId, taskId))) {
      // The task stopped running (it is picked up again on resume), or the agent is no longer configured.
      if (taskService.getTask(taskId).task.state !== 'running') return false;
      await this.giveUp(taskId, `verify_failed: implementer ${agentId} is not available`, failure);
      return false;
    }

    let ran: { runId: string; outcome: RunOutcome };
    try {
      ran = await this.runFix(taskId, worktree, agentId, failure, round);
    } finally {
      registry.release(agentId);
    }
    const { runId, outcome } = ran;

    if (TERMINAL_TASK_STATES.includes(taskService.getTask(taskId).task.state)) return false;
    if (!(await this.modules.guardMainRepo(taskId))) return false;
    if (outcome.state === 'succeeded') {
      await this.modules.workspace.commitAll(worktree, `[orchestra] integrate_fix ${round} (${agentId})`);
    } else {
      const failureKind = classifyFailure(outcome);
      const detail =
        failureKind === 'unavailable' ? unavailableDetail(outcome) : (outcome.error?.message ?? outcome.stopReason ?? outcome.state);
      if (failureKind === 'unavailable') registry.markUnavailable(agentId, detail);
      logger.warn('integrator: integrate_fix run did not succeed', {
        taskId,
        runId,
        agentId,
        failureKind,
        detail,
      });
      try {
        await this.modules.workspace.saveUncommitted(
          worktree,
          `refs/orchestra/stash/${runId}`,
          `[orchestra] uncommitted changes of run ${runId}`,
        );
      } catch (error) {
        // Verifying would test whatever the failed run left uncommitted.
        if (taskService.getTask(taskId).task.state === 'running') {
          await this.giveUp(taskId, `verify_failed: workspace_dirty: ${messageOf(error)}`, failure);
        }
        return false;
      }
    }
    try {
      await taskService.transitionTask(
        taskId,
        'integrating',
        `re-verifying after integrate_fix ${round}`,
        { runId, agentId, round },
        { from: 'running' },
      );
    } catch (error) {
      // Paused meanwhile: the resume starts the integration again.
      if (isInvalidState(error)) return false;
      throw error;
    }
    return true;
  }

  /** The fix run, started again on another model of the agent while it fails on its model (spec section 6.3). */
  private async runFix(
    taskId: string,
    worktree: string,
    agentId: string,
    failure: Failure,
    round: number,
  ): Promise<{ runId: string; outcome: RunOutcome }> {
    const { selector } = this.modules;
    const switchKey = { taskId, subtaskId: null, kind: 'integrate_fix' } as const;
    const failedModels: string[] = [];
    let fallbackFrom: string | undefined;
    // Ends: every switch spends one of the key's few switches, and no switch is offered without one left.
    for (;;) {
      const { handle, model, modelSource } = this.startFixRun(
        taskId,
        worktree,
        agentId,
        failure,
        round,
        failedModels,
        fallbackFrom,
      );
      const outcome = await handle.done;
      if (outcome.state === 'succeeded') return { runId: handle.runId, outcome };
      const failureKind = classifyFailure(outcome);
      const detail = this.modules.taskService.getTask(taskId);
      const agentCfg = this.modules.registry.config(agentId);
      const runModel = detail.runs.find((r) => r.id === handle.runId)?.model;
      const failedModel = model ?? runModel ?? agentCfg?.model ?? undefined;
      selector?.noteFailure(failureKind, agentId, failedModel);
      const nextExclude =
        failedModel && !failedModels.includes(failedModel) ? [...failedModels, failedModel] : failedModels;
      const hasTarget =
        selector !== undefined &&
        agentCfg !== undefined &&
        selector.selectSwitchTarget({
          kind: 'integrate_fix',
          agentId,
          agent: agentCfg,
          available: this.modules.registry.models(agentId),
          pins: detail.task.models,
          exclude: nextExclude,
        }).ok;
      const { step } = nextStep(failureKind, outcome, NO_RETRIES, RATE_LIMIT_DELAYS_MS, {
        modelSource,
        switchAvailable: hasTarget && (selector?.canSwitch(switchKey) ?? false),
      });
      if (step.kind !== 'switch_model' || !selector) {
        return { runId: handle.runId, outcome };
      }
      // The failed run's partial edits must not be committed with the next run's: keep them aside first, and
      // stop switching (the existing failure path) when that is not possible.
      try {
        await this.modules.workspace.saveUncommitted(
          worktree,
          `refs/orchestra/stash/${handle.runId}`,
          `[orchestra] uncommitted changes of run ${handle.runId}`,
        );
      } catch (error) {
        this.modules.logger.warn('integrator: could not save a failed integrate_fix run; not switching', {
          taskId,
          runId: handle.runId,
          error: messageOf(error),
        });
        return { runId: handle.runId, outcome };
      }
      selector.consumeSwitch(switchKey);
      if (failedModel && !failedModels.includes(failedModel)) {
        failedModels.push(failedModel);
      }
      fallbackFrom = handle.runId;
    }
  }

  private startFixRun(
    taskId: string,
    worktree: string,
    agentId: string,
    failure: Failure,
    round: number,
    excludeModels: readonly string[],
    fallbackFrom: string | undefined,
  ): { handle: RunHandle; model: string | undefined; modelSource: ModelSource } {
    const { taskService, runManager, config, selector, registry } = this.modules;
    const detail = taskService.getTask(taskId);
    rmSync(path.join(worktree, RESULT_FILE), { force: true });
    writeFileSync(
      path.join(worktree, TASK_FILE),
      buildTaskFile({
        task: detail.task,
        plan: detail.plans.filter((p) => p.status === 'approved').at(-1),
        depSummaries: [],
        runKind: 'integrate_fix',
        round,
      }),
    );
    const failingLog = [
      `$ ${failure.command}`,
      failure.tail.trim(),
      failure.timedOut ? '[timed out]' : `[exit code ${failure.exitCode}]`,
    ].join('\n');

    const agentCfg = registry.config(agentId);
    const sel =
      selector && agentCfg
        ? selector.select({
            kind: 'integrate_fix',
            agentId,
            agent: agentCfg,
            available: registry.models(agentId),
            pins: detail.task.models,
            exclude: excludeModels,
          })
        : undefined;
    const model = sel?.ok ? (sel.model ?? undefined) : undefined;
    const modelSource = sel?.ok ? sel.source : 'default';
    const handle = runManager.start({
      taskId,
      kind: 'integrate_fix',
      agentId,
      cwd: worktree,
      mode: 'edit',
      prompt: buildPrompt('integrate_fix', { failingLog }),
      model,
      modelSource,
      fallbackFrom,
      timeouts: runTimeouts(config()),
    });
    return { handle, model, modelSource };
  }

  /** From `running` (an integrate_fix that could not go ahead) back to `integrating`, then to the user. */
  private async giveUp(taskId: string, reason: string, failure: Failure): Promise<void> {
    try {
      await this.modules.taskService.transitionTask(taskId, 'integrating', reason, {}, { from: 'running' });
    } catch (error) {
      if (isInvalidState(error)) return;
      throw error;
    }
    await this.finish(taskId, { verifyFailed: true }, reason, {
      command: failure.command,
      logPath: failure.logPath,
    });
  }

  /** `integrating → awaiting_user_review`, with how verification ended when it did not pass. */
  private async finish(
    taskId: string,
    integration: TaskIntegration,
    reason: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const flagged = Object.keys(integration).length > 0;
    try {
      await this.modules.taskService.transitionTask(
        taskId,
        'awaiting_user_review',
        reason,
        { ...payload, ...integration },
        { from: 'integrating', integration: flagged ? integration : null },
      );
    } catch (error) {
      if (!isInvalidState(error)) throw error;
      this.modules.logger.warn('integrator: task moved before integration ended', { taskId, reason });
    }
  }

  /** Something threw during the integration: a task left `integrating` or `running` by it must not strand. */
  private async failStranded(taskId: string, error: unknown): Promise<void> {
    const { taskService, logger } = this.modules;
    logger.error('integrator: integration failed', { taskId, error: messageOf(error) });
    const state = taskService.getTask(taskId).task.state;
    if (state !== 'integrating' && state !== 'running') return;
    try {
      await taskService.transitionTask(taskId, 'failed', `orchestrator_error: ${messageOf(error)}`);
    } catch (e) {
      logger.error('integrator: could not fail a stranded task', { taskId, error: messageOf(e) });
    }
  }

  /** The task's integration worktree on its integration branch: made once, reused afterwards (and after a restart). */
  private async worktreeOf(task: TaskRecord): Promise<string> {
    const { workspace } = this.modules;
    const worktree = workspace.worktreePath(task.id, INTEGRATION_KEY);
    if (existsSync(worktree)) return worktree;
    // A registration whose directory vanished would make `worktree add` refuse the branch.
    await workspace.pruneWorktrees();
    return workspace.createWorktree({
      taskId: task.id,
      key: INTEGRATION_KEY,
      branch: task.integrationBranch,
      startPoint: task.baseCommit,
    });
  }

  private publish(taskId: string, payload: Record<string, unknown>): void {
    const { publisher, clock } = this.modules;
    publisher.transact((append) => {
      append({ taskId, type: 'integration.result', ts: clock.now(), payload });
    });
  }

  private subtask(subtaskId: string): SubtaskRecord {
    const found = this.modules.store.subtasks.get(subtaskId);
    if (!found) throw new OrchestraError(ErrorCodes.NotFound, `subtask ${subtaskId} not found`);
    return found;
  }
}

export function createIntegrator(modules: EngineModules, options: IntegratorOptions = {}): Integrator {
  return new DefaultIntegrator(modules, options);
}
