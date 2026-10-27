import type { EngineModules, Integrator, ReviewEngine } from '../../src/orchestrator/engine.ts';
import { createKeyedMutex } from '../../src/util/mutex.ts';

// Stand-ins for the ReviewEngine (Task 17) and the Integrator (Task 18) in the Engine tests.

/** Approves every subtask it is asked to review. */
export function autoApprove({ taskService }: EngineModules): ReviewEngine {
  return {
    review: async (subtaskId) => {
      await taskService.transitionSubtask(subtaskId, 'approved', 'stub review: auto-approve');
    },
  };
}

/**
 * Merges an approved subtask's branch into the integration branch for real (`--no-ff`, in an integration
 * worktree made once per task) and marks it `merged`; merges of one task are serialised.
 */
export function fakeMerge({ store, taskService, workspace }: EngineModules): Integrator {
  const mutex = createKeyedMutex();
  const worktrees = new Map<string, string>();
  return {
    mergeSubtask: (subtaskId) => {
      const subtask = store.subtasks.get(subtaskId);
      if (!subtask?.branch) throw new Error(`subtask ${subtaskId} has no branch`);
      const { taskId, branch, key, title } = subtask;
      return mutex.run(taskId, async () => {
        const task = taskService.getTask(taskId).task;
        let worktree = worktrees.get(taskId);
        if (!worktree) {
          worktree = await workspace.createWorktree({
            taskId,
            key: 'integration',
            branch: task.integrationBranch,
            startPoint: task.baseCommit,
          });
          worktrees.set(taskId, worktree);
        }
        const commit = await workspace.mergeNoFf(worktree, branch, `[orchestra] merge ${key}: ${title}`);
        await taskService.transitionSubtask(subtaskId, 'merged', 'stub merge');
        return { kind: 'merged' as const, commit };
      });
    },
  };
}
