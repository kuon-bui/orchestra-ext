import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSampleRepo } from '../../e2e/helpers/make-sample-repo.ts';
import { G1_CONVENTIONS, buildRepoConfig } from '../../e2e/helpers/g1-task.ts';

export {
  G1_AGENTS,
  G1_CONVENTIONS,
  G1_PLANNER,
  TASK_DESCRIPTION,
  TASK_MODE,
  TASK_MODELS,
  TASK_TITLE,
  buildRepoConfig,
  taskModelArgs,
} from '../../e2e/helpers/g1-task.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const MAIN_CLI = path.join(root, 'packages', 'core', 'src', 'cli', 'main.ts');

export const REPO_CONFIG = buildRepoConfig();

/**
 * Prepares a clean sample repo with orchestra config and docs/CONVENTIONS.md committed on main,
 * and runs orchestra trust --repo and --check to ensure verify is trusted.
 *
 * @param {object} [options]
 * @param {object} [options.config] Overrides for orchestra.config.json
 * @param {string} [options.home] Custom orchestra home directory
 * @param {NodeJS.ProcessEnv} [options.env] Custom environment variables
 * @param {boolean} [options.conventions] Write docs/CONVENTIONS.md (default true). Pass false for runs whose
 *   task edits existing files, which the conventions were not written for (run-9router-real.mjs).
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

  const conventions = options.conventions ?? true;
  if (conventions) {
    const docsDir = path.join(sampleRepo.path, 'docs');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(path.join(docsDir, 'CONVENTIONS.md'), G1_CONVENTIONS);
  }

  sampleRepo.git(['add', '.orchestra', ...(conventions ? ['docs'] : [])]);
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
