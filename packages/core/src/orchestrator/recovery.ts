import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { TaskState } from '@orchestra/protocol';
import type { Clock } from '../util/clock.ts';
import type { EventPublisher } from '../store/event-publisher.ts';
import type { Store } from '../store/index.ts';
import {
  defaultVerifyRunProcess,
  isAlive as defaultIsAlive,
  killTree as defaultKillTree,
} from '../util/process-tree.ts';
import { repoDataDir } from '../util/paths.ts';
import type { Logger } from '../util/log.ts';
import type { WorkspaceManager } from '../workspace/workspace-manager.ts';

const TERMINAL_TASK_STATES: readonly TaskState[] = ['completed', 'cancelled', 'failed'];

export type RecoverableRun = {
  id: string;
  task_id: string;
  subtask_id: string | null;
  pid: number | null;
  started_at?: number | null;
};

export type RecoveryOptions = {
  store: Store;
  workspace: WorkspaceManager;
  repoPath: string;
  logger: Logger;
  publisher?: EventPublisher;
  startPlanning?: (taskId: string) => Promise<void> | void;
  startIntegration?: (taskId: string) => Promise<void> | void;
  tickTask?: (taskId: string) => Promise<void> | void;
  resumeTask?: (taskId: string) => Promise<void> | void;
  /** I5: transition in_progress → ready via TaskService (emits subtask.state_changed). */
  setSubtaskReady?: (subtaskId: string) => Promise<void> | void;
  /** I5: transition in_progress → blocked when clean fails. */
  setSubtaskBlocked?: (subtaskId: string, reason: string) => Promise<void> | void;
  /** Custom clock for deterministic timestamps in events. */
  clock?: Pick<Clock, 'now'>;
  /** Git branch prefix (defaults to 'orchestra/'). */
  branchPrefix?: string;
  /** I4 injectables (tests). Defaults: util/process-tree. */
  isAlive?: (pid: number) => boolean;
  verifyRunProcess?: (run: RecoverableRun) => boolean;
  isOrchestraRunProcess?: (pid: number) => boolean;
  killTree?: (pid: number) => Promise<void>;
};

export type PurgeOptions = {
  store: Store;
  repoPath: string;
  retentionDays?: number;
  now?: number;
};

export async function recover(options: RecoveryOptions): Promise<void> {
  const {
    store,
    workspace,
    logger,
    publisher,
    startPlanning,
    startIntegration,
    tickTask,
    resumeTask,
    setSubtaskReady,
    setSubtaskBlocked,
    clock,
    branchPrefix,
    isAlive = defaultIsAlive,
    killTree = defaultKillTree,
  } = options;

  const verifier =
    options.verifyRunProcess ??
    (options.isOrchestraRunProcess
      ? (run: RecoverableRun) => run.pid !== null && options.isOrchestraRunProcess!(run.pid)
      : defaultVerifyRunProcess);

  // 1. Recover active runs across all tasks
  const allActiveRuns = store.db.sqlite
    .prepare("SELECT id, task_id, subtask_id, pid, started_at FROM runs WHERE state IN ('queued', 'starting', 'running')")
    .all() as RecoverableRun[];

  for (const r of allActiveRuns) {
    logger.info('recovery: failing orphaned run', { runId: r.id, taskId: r.task_id });
    store.runs.update(r.id, {
      state: 'failed',
      stopReason: 'core_restart',
    });
    publisher?.transact((append) => {
      append({
        taskId: r.task_id,
        runId: r.id,
        type: 'run.ended',
        ts: clock ? clock.now() : Date.now(),
        payload: { state: 'failed', stopReason: 'core_restart' },
      });
    });

    let orphanKilledOrDead = true;
    if (r.pid !== null && isAlive(r.pid)) {
      if (verifier(r)) {
        logger.info('recovery: killing orphaned run process', { runId: r.id, pid: r.pid });
        await killTree(r.pid);
      } else {
        orphanKilledOrDead = false;
        logger.warn('recovery: skipping kill; pid alive but not verified orchestra run process', {
          runId: r.id,
          pid: r.pid,
        });
      }
    }

    if (r.subtask_id) {
      const subtask = store.subtasks.get(r.subtask_id);
      if (subtask && subtask.state === 'in_progress') {
        if (!orphanKilledOrDead) {
          if (setSubtaskBlocked) {
            await setSubtaskBlocked(subtask.id, `orphan_process_unverified: pid ${r.pid}`);
          } else {
            store.subtasks.update(subtask.id, { state: 'blocked' });
          }
          continue;
        }

        const worktree = workspace.worktreePath(r.task_id, subtask.key);
        let cleanOk = true;
        let cleanError = '';
        if (existsSync(worktree)) {
          try {
            await workspace.cleanWorktreeToCommit(
              worktree,
              'HEAD',
              `refs/orchestra/stash/${r.id}`,
              subtask.branch,
            );
          } catch (e) {
            cleanOk = false;
            cleanError = String(e);
            logger.warn('recovery: failed to clean subtask worktree', {
              subtaskId: subtask.id,
              error: cleanError,
            });
          }
        }
        if (cleanOk) {
          if (setSubtaskReady) {
            await setSubtaskReady(subtask.id);
          } else {
            store.subtasks.update(subtask.id, { state: 'ready' });
          }
        } else if (setSubtaskBlocked) {
          await setSubtaskBlocked(subtask.id, `clean_worktree_failed: ${cleanError}`);
        } else {
          store.subtasks.update(subtask.id, { state: 'blocked' });
        }
      }
    }
  }

  // 2. Tasks in planning
  const planningTasks = store.tasks.list({ state: 'planning' });
  for (const task of planningTasks) {
    await clearPlanWorkspace(workspace, task.id, branchPrefix ?? 'orchestra/');
    await startPlanning?.(task.id);
  }

  // 3. Tasks in integrating
  const integratingTasks = store.tasks.list({ state: 'integrating' });
  for (const task of integratingTasks) {
    await startIntegration?.(task.id);
  }

  // 4. Tasks in running
  const runningTasks = store.tasks.list({ state: 'running' });
  for (const task of runningTasks) {
    if (resumeTask) {
      await resumeTask(task.id);
    } else if (tickTask) {
      await tickTask(task.id);
    }
  }
}

/**
 * Removes what an interrupted planning left behind, the `plan` worktree and the `<prefix><taskId>-plan`
 * branch, so that planning can start afresh (recovery step 2, and `task.continue` into planning). Failures
 * to remove are ignored: planning reports its own error if the leftovers are still in its way.
 */
export async function clearPlanWorkspace(
  workspace: WorkspaceManager,
  taskId: string,
  branchPrefix: string,
): Promise<void> {
  const planWorktree = workspace.worktreePath(taskId, 'plan');
  if (existsSync(planWorktree)) {
    try {
      await workspace.removeWorktree(planWorktree, { force: true });
    } catch {
      // ignore
    }
  }
  const branch = `${branchPrefix}${taskId}-plan`;
  if (await workspace.branchExists(branch)) {
    try {
      await workspace.deleteBranch(branch);
    } catch {
      // ignore
    }
  }
}

export async function purgeOldTasks(options: PurgeOptions): Promise<number> {
  const { store, repoPath, retentionDays = 30, now = Date.now() } = options;
  if (retentionDays <= 0) return 0;

  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const terminalTasks = store.tasks
    .list()
    .filter((t) => TERMINAL_TASK_STATES.includes(t.state) && t.updatedAt < cutoff);

  if (terminalTasks.length === 0) return 0;

  const dataDir = repoDataDir(repoPath);

  for (const task of terminalTasks) {
    // Delete transcripts
    const runs = store.runs.listByTask(task.id);
    for (const run of runs) {
      const transcriptFile = path.join(dataDir, 'transcripts', `${run.id}.jsonl`);
      if (existsSync(transcriptFile)) {
        try {
          rmSync(transcriptFile, { force: true });
        } catch {
          // ignore
        }
      }
    }

    // Delete logs
    const taskLogDir = path.join(dataDir, 'logs', task.id);
    if (existsSync(taskLogDir)) {
      try {
        rmSync(taskLogDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    // Delete DB rows in transaction
    store.db.transaction(() => {
      store.db.sqlite
        .prepare('DELETE FROM permission_requests WHERE run_id IN (SELECT id FROM runs WHERE task_id = ?)')
        .run(task.id);
      store.db.sqlite
        .prepare('DELETE FROM reviews WHERE subtask_id IN (SELECT id FROM subtasks WHERE task_id = ?)')
        .run(task.id);
      store.db.sqlite.prepare('DELETE FROM runs WHERE task_id = ?').run(task.id);
      store.db.sqlite
        .prepare('DELETE FROM subtask_deps WHERE subtask_id IN (SELECT id FROM subtasks WHERE task_id = ?)')
        .run(task.id);
      store.db.sqlite.prepare('DELETE FROM subtasks WHERE task_id = ?').run(task.id);
      store.db.sqlite.prepare('DELETE FROM plans WHERE task_id = ?').run(task.id);
      store.db.sqlite.prepare('DELETE FROM events WHERE task_id = ?').run(task.id);
      store.db.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
    });
  }

  return terminalTasks.length;
}
