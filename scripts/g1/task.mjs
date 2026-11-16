import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSampleRepo } from '../../e2e/helpers/make-sample-repo.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const MAIN_CLI = path.join(root, 'packages', 'core', 'src', 'cli', 'main.ts');

export const TASK_TITLE = 'Add multiply and divide functions with strict input validation and unit tests';

export const TASK_DESCRIPTION = `Plan must divide the work into exactly 2 independent subtasks (dependsOn: [] for both) with non-overlapping file paths:
- Subtask S1 (preferredAgent: "claude"): implement multiply(a, b) in src/multiply.js and tests in test/multiply.test.js.
- Subtask S2 (preferredAgent: "codex"): implement divide(a, b) in src/divide.js and tests in test/divide.test.js.

Strict acceptance criteria for each function (reviewers must verify each criterion thoroughly and request changes if any are missing or unmet):
1. Both functions must throw a TypeError with the exact message "Arguments must be finite numbers" if either argument is not a finite number (e.g. NaN, Infinity, -Infinity, strings, null, undefined, objects, booleans, BigInt).
2. divide(a, b) must throw a RangeError with the exact message "Division by zero" when b === 0.
3. Modules must provide both a named export (multiply / divide) and a default export of the function.
4. Complete JSDoc comments are mandatory: for divide(a, b), JSDoc must include @summary, @version 1.0.0, @param tags, @returns tag, @throws {TypeError}, @throws {RangeError}, and THREE distinct @example tags showing (a) valid division, (b) TypeError when argument is not finite, and (c) RangeError when dividing by zero. Reviewer must verify all three @example tags exist and request changes (verdict: request_changes, met: false) if any example tag is omitted.
5. Comprehensive unit tests covering normal calculations, signed zero (-0 preserves sign), and all 8 invalid types in both parameter positions must pass node --test. Specifically for test/multiply.test.js, there must be a standalone test block specifically titled "signed zero handling" using Object.is. Reviewer must mark met: false and request changes if this standalone suite block is omitted.`;

export const TASK_MODE = 'auto';

export function buildRepoConfig(overrides = {}) {
  return {
    version: 1,
    roles: {
      planner: 'claude',
      implementers: ['claude', 'codex'],
      reviewers: ['claude', 'codex'],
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
      defaultMode: 'allow_listed',
      allowCommands: [
        'node *',
        'npm *',
        'git *',
      ],
      network: 'deny',
    },
    git: {
      keepBranches: true,
    },
    ...overrides,
  };
}

export const REPO_CONFIG = buildRepoConfig();

/**
 * Prepares a clean sample repo with orchestra config committed on main,
 * and runs orchestra trust --repo and --check to ensure verify is trusted.
 *
 * @param {object} [options]
 * @param {object} [options.config] Overrides for orchestra.config.json
 * @param {string} [options.home] Custom orchestra home directory
 * @param {NodeJS.ProcessEnv} [options.env] Custom environment variables
 * @returns {import('../../e2e/helpers/make-sample-repo.ts').SampleRepo}
 */
export function prepareSampleRepo(options = {}) {
  const sampleRepo = makeSampleRepo();
  const orchestraDir = path.join(sampleRepo.path, '.orchestra');
  mkdirSync(orchestraDir, { recursive: true });

  const config = buildRepoConfig(options.config);
  writeFileSync(
    path.join(orchestraDir, 'orchestra.config.json'),
    JSON.stringify(config, null, 2) + '\n',
  );

  sampleRepo.git(['add', '.orchestra']);
  sampleRepo.git(['commit', '-q', '-m', 'Add orchestra config']);

  const porcelain = sampleRepo.git(['status', '--porcelain']);
  if (porcelain) {
    throw new Error(`Sample repo not clean after prepare: ${porcelain}`);
  }

  const homeArgs = options.home ? ['--home', options.home] : [];

  execFileSync(process.execPath, [MAIN_CLI, 'trust', '--repo', sampleRepo.path, ...homeArgs], {
    stdio: 'pipe',
    env: options.env ?? process.env,
  });

  execFileSync(process.execPath, [MAIN_CLI, 'trust', '--repo', sampleRepo.path, '--check', ...homeArgs], {
    stdio: 'pipe',
    env: options.env ?? process.env,
  });

  return sampleRepo;
}
