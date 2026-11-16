/**
 * The G1 task shared by the real CLI run, the MCP smoke script and the Claude Code CLI repeat
 * (scripts/g1/task.mjs re-exports it). Pure data, so the config can be checked by tests.
 *
 * Agents (user decision 2026-11-16): Claude and 9router, with several models of each; Codex is not used.
 */

export const G1_PLANNER = 'claude';
/** The two agents that implement in parallel and review each other: S1 → claude, S2 → 9router. */
export const G1_AGENTS = ['claude', '9router'] as const;

export const TASK_TITLE = 'Add multiply and divide functions with strict input validation and unit tests';

export const TASK_DESCRIPTION = `Plan must divide the work into exactly 2 independent subtasks (dependsOn: [] for both) with non-overlapping file paths:
- Subtask S1 (preferredAgent: "claude"): implement multiply(a, b) in src/multiply.js and tests in test/multiply.test.js.
- Subtask S2 (preferredAgent: "9router", preferredModel: "ds/deepseek-v4.1-flash"): implement divide(a, b) in src/divide.js and tests in test/divide.test.js.

Run the tests with the plain command \`npm test\` only; other commands may be refused.

Strict acceptance criteria for each function (reviewers must verify each criterion thoroughly and request changes if any are missing or unmet):
1. Both functions must throw a TypeError with the exact message "Arguments must be finite numbers" if either argument is not a finite number (e.g. NaN, Infinity, -Infinity, strings, null, undefined, objects, booleans, BigInt).
2. divide(a, b) must throw a RangeError with the exact message "Division by zero" when b === 0.
3. Modules must provide both a named export (multiply / divide) and a default export of the function.
4. Complete JSDoc comments are mandatory: for divide(a, b), JSDoc must include @summary, @version 1.0.0, @param tags, @returns tag, @throws {TypeError}, @throws {RangeError}, and THREE distinct @example tags showing (a) valid division, (b) TypeError when argument is not finite, and (c) RangeError when dividing by zero. Reviewer must verify all three @example tags exist and request changes (verdict: request_changes, met: false) if any example tag is omitted.
5. Comprehensive unit tests covering normal calculations, signed zero (-0 preserves sign), and all 8 invalid types in both parameter positions must pass node --test. Specifically for test/multiply.test.js, there must be a standalone test block specifically titled "signed zero handling" using Object.is. Reviewer must mark met: false and request changes if this standalone suite block is omitted.`;

export const TASK_MODE = 'auto';

/**
 * Model pins per run kind, so the run uses several models of each agent. Implement and review are not
 * pinned: a pin with an agent would send every subtask of that kind to one agent. There, Claude uses its
 * default model and 9router picks from its `modelTiers` (S2 asks for a model through preferredModel).
 */
export const TASK_MODELS: Record<string, { agent: string; model: string }> = {
  plan: { agent: 'claude', model: 'opus' },
  integrate_fix: { agent: 'claude', model: 'sonnet' },
};

/** `orchestra run` arguments for TASK_MODELS. */
export function taskModelArgs(models = TASK_MODELS): string[] {
  return Object.entries(models).flatMap(([kind, pin]) => ['--model', `${kind}=${pin.agent}:${pin.model}`]);
}

/**
 * Repo config for the G1 sample repo. It has no `allowCommands` and no `defaultMode`: a repo config may only
 * tighten permissions (config/tighten.ts), so both would be dropped with a warning and the run would ask
 * the user about every command. The defaults (`ask`, `npm test` allowed) apply; network is tightened to deny.
 */
export function buildRepoConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    roles: {
      planner: G1_PLANNER,
      implementers: [...G1_AGENTS],
      reviewers: [...G1_AGENTS],
    },
    orchestration: {
      mode: 'auto',
      maxParallelRuns: 2,
      maxReviewRounds: 2,
      maxIntegrationFixes: 1,
      requireDifferentReviewer: true,
    },
    verify: ['node --test'],
    permissions: {
      network: 'deny',
    },
    git: {
      keepBranches: true,
    },
    ...overrides,
  };
}
