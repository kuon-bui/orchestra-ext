import type { TaskState } from '@orchestra/protocol';
import type { BadgeVariant } from './Badge.tsx';
import type { TranslationDict } from '../store/i18n.ts';

/** A failed task's reason in plain words; a reason without a known shape is shown as the core wrote it. */
export function failReasonText(reason: string, t: TranslationDict): string {
  const fill = (template: string, detail: string) => template.replace('{detail}', () => detail);
  if (reason === 'main_repo_modified' || reason.startsWith('main_repo_modified:'))
    return t.failMainRepoModified;
  const planning = /^planning failed[^:]*:\s*([\s\S]*)$/.exec(reason);
  if (planning) return fill(t.failPlanning, planning[1]!);
  const orchestrator = /^orchestrator_error:\s*([\s\S]*)$/.exec(reason);
  if (orchestrator) return fill(t.failOrchestrator, orchestrator[1]!);
  return reason;
}

/** The badge colour of a task state. */
export function stateBadgeVariant(state: TaskState): BadgeVariant {
  switch (state) {
    case 'running':
    case 'planning':
    case 'integrating':
      return 'running';
    case 'completed':
      return 'success';
    case 'awaiting_user_review':
    case 'awaiting_plan_approval':
      return 'info';
    case 'failed':
      return 'error';
    case 'paused':
      return 'warning';
    default:
      return 'default';
  }
}
