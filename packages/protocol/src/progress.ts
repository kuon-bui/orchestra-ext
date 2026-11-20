import type { AgentEvent } from './agent.ts';
import type { TaskState } from './states.ts';
import type { LastActivity, TaskStep } from './rpc.ts';

/** Longest `LastActivity.text`; longer text ends with an ellipsis. */
export const LAST_ACTIVITY_MAX_CHARS = 160;

/**
 * Coarse step of a task. `paused` and `failed` show the step they came from (`pausedFrom`/`failedFrom`,
 * `plan` when unknown). `cancelled` has no step of its own: callers that know where it was cancelled from
 * pass that state instead; a bare `cancelled` is `plan`.
 */
export function stepOf(state: TaskState, pausedFrom?: TaskState, failedFrom?: TaskState): TaskStep {
  switch (state) {
    case 'draft':
    case 'planning':
      return 'plan';
    case 'awaiting_plan_approval':
      return 'approve';
    case 'running':
      return 'implement';
    case 'integrating':
      return 'integrate';
    case 'awaiting_user_review':
    case 'completed':
      return 'result';
    case 'paused':
      return pausedFrom === undefined || pausedFrom === 'paused' ? 'plan' : stepOf(pausedFrom);
    case 'failed':
      return failedFrom === undefined || failedFrom === 'failed' ? 'plan' : stepOf(failedFrom);
    case 'cancelled':
      return 'plan';
  }
}

function cut(text: string): string {
  const chars = Array.from(text);
  return chars.length > LAST_ACTIVITY_MAX_CHARS ? `${chars.slice(0, LAST_ACTIVITY_MAX_CHARS - 1).join('')}…` : text;
}

/**
 * The visible activity an agent event stands for: a tool call (its title and first path) or the first
 * non-empty line of an answer message. Thoughts, usage, plans and everything else are not activity.
 */
export function lastActivityOf(event: AgentEvent, ts: number): LastActivity | undefined {
  if (event.kind === 'tool_call') {
    const path = event.paths?.[0];
    return { kind: 'tool_call', text: cut(path ? `${event.title} ${path}` : event.title), ts };
  }
  if (event.kind === 'message' && event.channel === 'answer') {
    const line = event.text.split(/\r?\n/).find((l) => l.trim() !== '');
    if (line === undefined) return undefined;
    return { kind: 'message', text: cut(line.trim()), ts };
  }
  return undefined;
}
