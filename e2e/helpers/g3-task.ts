/**
 * The G3 task (spec 2026-11-18-p3-g3-design.md §5.7): the G1 task with its traps and docs/CONVENTIONS.md, split into
 * exactly two subtasks so that agy works over ACP in both roles:
 * - S1: agy implements, claude reviews;
 * - S2: claude implements, agy reviews.
 *
 * `preferredAgent` picks only the implementer. Reviewers come from `roles.reviewers` through `pickReviewer`, which
 * drops the implementer and prefers another provider: S1 (agy, google) gets claude, S2 (claude, anthropic) gets agy.
 * `roles.implementers: ['agy']` keeps S1 waiting for agy instead of moving to another agent, and makes agy do any
 * integrate_fix. Pure data, so tests can check it.
 */
import { G1_PLANNER, TASK_RULES, TASK_TITLE as G1_TASK_TITLE } from './g1-task.ts';

/** The two agents of G3, in the order of `roles.reviewers`. */
export const G3_AGENTS = ['agy', 'claude'] as const;

export const TASK_TITLE = G1_TASK_TITLE;

export const TASK_DESCRIPTION = `Plan must split the work into exactly 2 independent subtasks (dependsOn: [] for both) with non-overlapping file paths:
- Subtask S1 (preferredAgent: "agy"): implement compareVersions(a, b) in src/compare-versions.js and tests in test/compare-versions.test.js.
- Subtask S2 (preferredAgent: "claude"): implement allocate(totalCents, ratios) in src/allocate.js and tests in test/allocate.test.js.

${TASK_RULES}`;

/** `step`, so the plan waits until it is approved from the VS Code board (criterion shared-board). */
export const TASK_MODE = 'step';

/**
 * Repo config for the G3 sample repo. `allowCommands` narrows the defaults to two git commands (a repo config may
 * only narrow the list, config/tighten.ts), so `npm test` always asks and IntelliJ answers it.
 */
export function buildG3RepoConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    roles: {
      planner: G1_PLANNER,
      implementers: ['agy'],
      reviewers: [...G3_AGENTS],
    },
    orchestration: {
      mode: TASK_MODE,
      maxParallelRuns: 2,
      maxReviewRounds: 2,
      maxIntegrationFixes: 1,
      requireDifferentReviewer: true,
    },
    verify: ['node --test'],
    permissions: {
      network: 'deny',
      allowCommands: ['git status', 'git diff *'],
    },
    git: {
      keepBranches: true,
    },
    ...overrides,
  };
}
