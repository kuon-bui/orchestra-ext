/**
 * The G1 task shared by the real CLI run, the MCP smoke script and the Claude Code CLI repeat
 * (scripts/g1/task.mjs re-exports it). Pure data, so the config can be checked by tests.
 *
 * Agents (user decision 2026-11-16): Claude and 9router, with several models of each; Codex is not used.
 *
 * The task has real traps so that review can catch a real mistake (G1 criterion 3), see
 * docs/superpowers/specs/2026-11-16-g1-task-trap-design.md: S1 compareVersions (SemVer 2.0.0 grammar and
 * precedence), S2 allocate (largest remainder, negative totals, ties), and docs/CONVENTIONS.md in the sample
 * repo, which the text only points at. The text states rules only and never the values that trip agents up:
 * an implementer who reads them writes a test for them and fixes the bug before review.
 */

export const G1_PLANNER = 'claude';
/** The two agents that implement in parallel and review each other: S1 → claude, S2 → 9router. */
export const G1_AGENTS = ['claude', '9router'] as const;

export const TASK_TITLE = 'Add compareVersions and allocate with strict validation and unit tests';

/**
 * Everything in the task text after the subtask list: the test command, the conventions file, the no-example rule
 * and the behaviour rules. G3 (e2e/helpers/g3-task.ts) uses the same rules with other agents.
 */
export const TASK_RULES = `Run the tests with the plain command \`npm test\` only; other commands may be refused.

Code and tests must follow every rule in docs/CONVENTIONS.md. In the plan, reference that file in each subtask's acceptance criteria; do not copy or restate its rules.

Write each subtask's acceptance criteria in general terms that restate the behaviour rules below. Do not add concrete example inputs or expected outputs to the plan: choosing the edge cases is part of the implementer's work, and the reviewer checks them.

Behaviour of compareVersions(a, b):
- Returns -1, 0 or 1 according to the precedence rules of SemVer 2.0.0 (section 11). Build metadata is ignored for ordering.
- Throws a TypeError if either argument is not a string, or is not a valid version according to the SemVer 2.0.0 grammar. A leading "v" and surrounding whitespace are not accepted.

Behaviour of allocate(totalCents, ratios):
- Splits the integer totalCents into one integer part per ratio using the largest remainder method; when remainders are equal, the part with the lower index gets the extra cent.
- The parts always sum exactly to totalCents.
- For a negative total, allocate(-t, ratios) equals allocate(t, ratios) with every part negated.
- Throws a TypeError if totalCents is not a safe integer or ratios is not an array of finite numbers, and a RangeError if ratios is empty, contains a negative number, or sums to 0.

Reviewers must check every behaviour rule above with edge cases of their own choosing, and every rule in docs/CONVENTIONS.md, and must return request_changes (met: false) for any criterion that is not met.`;

export const TASK_DESCRIPTION = `Plan must split the work into exactly 2 independent subtasks (dependsOn: [] for both) with non-overlapping file paths:
- Subtask S1 (preferredAgent: "claude"): implement compareVersions(a, b) in src/compare-versions.js and tests in test/compare-versions.test.js.
- Subtask S2 (preferredAgent: "9router", preferredModel: "gcli/grok-4.5"): implement allocate(totalCents, ratios) in src/allocate.js and tests in test/allocate.test.js.

${TASK_RULES}`;

/**
 * Content of docs/CONVENTIONS.md in the G1 sample repo (written by scripts/g1/task.mjs#prepareSampleRepo).
 * Every rule can be checked by reading the code, and no rule makes both subtasks edit the same file.
 */
export const G1_CONVENTIONS = `# Conventions

Rules for the code and tests in files a task adds. Existing files are not required to change to follow them.

1. Every new file in \`src/\` starts with the line \`// SPDX-License-Identifier: MIT\`.
2. Use named exports only; a module has no default export.
3. Error messages have the form "<functionName>: <description>", for example "compareVersions: a is not a valid SemVer 2.0.0 version".
4. Validate parameters in the order they are declared.
5. Arrays returned to the caller are frozen with \`Object.freeze\`; input arrays are never modified.
6. Every exported function has JSDoc with \`@param\`, \`@returns\`, one \`@throws\` per error type it throws, and at least one \`@example\`.
7. Tests use \`node:test\`. The outermost \`describe\` is named exactly after the function under test and contains a \`describe('invalid input')\` block.
8. No \`console\` calls in \`src/\`, and no dependencies.
`;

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
