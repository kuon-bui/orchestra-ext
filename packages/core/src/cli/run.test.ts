import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSampleRepo } from '../../../../e2e/helpers/make-sample-repo.ts';
import type { SampleRepo } from '../../../../e2e/helpers/make-sample-repo.ts';
import { trustRepoAgent } from '../config/trust.ts';
import { readCoreLock, releaseCoreLock } from '../rpc/lock.ts';
import { killTree } from '../util/process-tree.ts';

vi.setConfig({ testTimeout: 120_000 });

const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));

let repo: SampleRepo;
let home: string;
let savedHome: string | undefined;

function writeMockConfig(repoPath: string): void {
  const dir = path.join(repoPath, '.orchestra');
  mkdirSync(dir, { recursive: true });
  const mock = (scenario: string, roles: string[]) => ({
    transport: 'acp',
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: { ORCHESTRA_MOCK_SCENARIO: scenarioPath(scenario) },
    roles,
    maxConcurrent: 2,
  });
  writeFileSync(
    path.join(dir, 'orchestra.config.json'),
    JSON.stringify(
      {
        version: 1,
        agents: {
          'mock-planner': mock('plan-ok', ['planner']),
          'mock-impl': mock('implement-per-subtask', ['implementer']),
          'mock-reviewer': mock('review-approve', ['reviewer']),
        },
        roles: {
          planner: 'mock-planner',
          implementers: ['mock-impl'],
          reviewers: ['mock-reviewer'],
        },
        orchestration: {
          mode: 'auto',
          maxParallelRuns: 2,
          maxReviewRounds: 2,
          maxIntegrationFixes: 1,
          requireDifferentReviewer: true,
        },
        verify: [],
        permissions: {
          defaultMode: 'allow_listed',
          allowCommands: ['node --version', 'node *', 'npm test', 'npm run *', 'git status', 'git diff *'],
          network: 'allow',
        },
        git: { branchPrefix: 'orchestra/', keepBranches: true, defaultOnApprove: 'keep_branch' },
      },
      null,
      2,
    ) + '\n',
  );
}

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-run-cli-')));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = makeSampleRepo();
  writeMockConfig(repo.path);
  trustRepoAgent({ repoPath: repo.path, homeDir: process.env.ORCHESTRA_HOME });
});

afterEach(async () => {
  const lock = readCoreLock(repo.path);
  if (lock) {
    await killTree(lock.pid);
    releaseCoreLock(repo.path);
  }
  // Allow Windows to release file handles after process kill
  await new Promise((r) => setTimeout(r, 500));
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

describe('orchestra run (child process)', () => {
  it('run --yes --mode auto against mock agents completes with exit 0', async () => {
    const result = await runCli(
      [
        'run',
        'Add a greeting module and document it.',
        '--repo',
        repo.path,
        '--mode',
        'auto',
        '--yes',
        '--title',
        'greeting',
      ],
      { ...process.env, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME! },
    );
    expect(result.code, `stderr=${result.stderr}\nstdout=${result.stdout}`).toBe(0);
    expect(result.stdout).toMatch(/task completed/);
  });

  it('refuses to auto-approve in step mode when stdin is not a TTY and --yes is omitted', async () => {
    const result = await runCli(
      [
        'run',
        'Add a greeting module.',
        '--repo',
        repo.path,
        '--mode',
        'step',
        '--title',
        'greeting',
      ],
      { ...process.env, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME! },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--yes');
  });
});
