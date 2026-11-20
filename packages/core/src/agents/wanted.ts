import type { ConfigV1, TaskState } from '@orchestra/protocol';
import type { Store } from '../store/index.ts';

/** Tasks in these states can still start a run, so the agents they name may be used soon. */
const IN_FLIGHT: readonly TaskState[] = ['planning', 'awaiting_plan_approval', 'running', 'integrating'];

/**
 * Whether anything configured or in progress names the agent: a role in the config, or a task in flight (its
 * planner, its model pins, the agent assigned to its subtasks, the agent a proposed plan prefers). The registry
 * uses it to probe an on-demand agent (agy: a probe opens a real session) only when it may be used.
 */
export function agentWanted(
  id: string,
  config: ConfigV1,
  store: Pick<Store, 'tasks' | 'plans' | 'subtasks'>,
): boolean {
  const roles = config.roles;
  if (roles?.planner === id || roles?.implementers?.includes(id) || roles?.reviewers?.includes(id)) return true;
  for (const state of IN_FLIGHT) {
    for (const task of store.tasks.list({ state })) {
      if (task.plannerAgent === id) return true;
      if (Object.values(task.models ?? {}).some((pin) => pin?.agent === id)) return true;
      if (store.subtasks.listByTask(task.id).some((subtask) => subtask.assignedAgent === id)) return true;
      const proposed = store.plans.listByTask(task.id).filter((plan) => plan.status === 'proposed');
      if (proposed.some((plan) => plan.body.subtasks.some((subtask) => subtask.preferredAgent === id))) return true;
    }
  }
  return false;
}
