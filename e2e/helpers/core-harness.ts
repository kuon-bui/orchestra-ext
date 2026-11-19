import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connectOrSpawn,
  killTree,
  readCoreLock,
  releaseCoreLock,
  trustRepoAgent,
  type RpcClient,
} from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import type { CoreEvent, TaskBudget, TaskDetail, TaskState } from '@orchestra/protocol';
import { makeSampleRepo } from './make-sample-repo.ts';
import type { SampleRepo } from './make-sample-repo.ts';

export const SCENARIOS_ROOT = fileURLToPath(new URL('../fixtures/scenarios/', import.meta.url));
const MAIN = fileURLToPath(new URL('../../packages/core/src/cli/main.ts', import.meta.url));

export type CoreHarness = {
  repo: SampleRepo;
  home: string;
  client: RpcClient;
  events: CoreEvent[];
  scenarioCase: string;
  cleanup(): Promise<void>;
  waitForTaskState(taskId: string, states: readonly TaskState[], timeoutMs?: number): Promise<TaskDetail>;
  waitForEvent(taskId: string, type: string, timeoutMs?: number): Promise<CoreEvent>;
  createAndDrive(opts: {
    title?: string;
    description?: string;
    budget?: TaskBudget;
    models?: Record<string, { agent?: string; model: string }>;
    decision?: 'keep_branch' | 'merge' | 'reject';
  }): Promise<TaskDetail>;
};

export type HarnessOptions = {
  scenarioCase: string;
  /** Extra orchestration/limits overrides. */
  limits?: Record<string, unknown>;
  orchestration?: Record<string, unknown>;
  /** Extra git overrides (merged onto harness defaults). */
  git?: Record<string, unknown>;
  verify?: string[];
  /** Per-agent ORCHESTRA_MOCK_STATE_FILE basenames (crash/retry). */
  statefulAgents?: string[];
  idleTimeoutSec?: number;
  /** Override roles.implementers (default both mock-claude and mock-codex). */
  implementers?: string[];
  /** Override entire agents configuration. */
  agents?: Record<string, unknown> | ((home: string, caseRoot: string) => Record<string, unknown>);
  /** Override entire roles configuration. */
  roles?: Record<string, unknown>;
};

export function mockAgent(
  scenarioDir: string,
  roles: string[],
  stateFile?: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    transport: 'acp',
    command: process.execPath,
    args: [MOCK_AGENT_MAIN],
    env: {
      ORCHESTRA_MOCK_SCENARIO_DIR: scenarioDir,
      ...(stateFile ? { ORCHESTRA_MOCK_STATE_FILE: stateFile } : {}),
    },
    roles,
    maxConcurrent: 2,
    ...(extra ?? {}),
  };
}

function absentAgy(home: string): Record<string, unknown> {
  return {
    transport: 'acp',
    command: path.join(home, 'agy-not-installed'),
    roles: ['implementer', 'reviewer'],
    maxConcurrent: 1,
  };
}

export function writeCoreConfig(repoPath: string, home: string, opts: HarnessOptions): void {
  const dir = path.join(repoPath, '.orchestra');
  mkdirSync(dir, { recursive: true });
  const caseRoot = path.join(SCENARIOS_ROOT, opts.scenarioCase);
  const state = (id: string) =>
    opts.statefulAgents?.includes(id) ? path.join(home, `state-${id}`) : undefined;
  const configuredAgents =
    typeof opts.agents === 'function'
      ? opts.agents(home, caseRoot)
      : (opts.agents ?? {
          'mock-claude': mockAgent(
            path.join(caseRoot, 'mock-claude'),
            ['planner', 'implementer'],
            state('mock-claude'),
          ),
          'mock-codex': mockAgent(
            path.join(caseRoot, 'mock-codex'),
            ['implementer'],
            state('mock-codex'),
          ),
          'mock-reviewer': mockAgent(path.join(caseRoot, 'mock-reviewer'), ['reviewer']),
        });
  writeFileSync(
    path.join(dir, 'orchestra.config.json'),
    `${JSON.stringify(
      {
        version: 1,
        // The built-in agy is the user's real Antigravity CLI (P3.2): its health probe would launch it, so e2e
        // cores see it as not installed unless a case configures agy itself.
        agents: { agy: absentAgy(home), ...configuredAgents },
        roles: opts.roles ?? {
          planner: 'mock-claude',
          implementers: opts.implementers ?? ['mock-claude', 'mock-codex'],
          reviewers: ['mock-reviewer'],
        },
        orchestration: {
          mode: 'auto',
          maxParallelRuns: 3,
          maxReviewRounds: 2,
          maxIntegrationFixes: 2,
          requireDifferentReviewer: true,
          ...(opts.orchestration ?? {}),
        },
        verify: opts.verify ?? [],
        limits: {
          runHardTimeoutSec: 8,
          runIdleTimeoutSec: 4,
          taskBudgetUsd: 5,
          taskMaxTokens: 2_000_000,
          ...(opts.limits ?? {}),
        },
        permissions: {
          defaultMode: 'ask',
          allowCommands: ['node *', 'node --test', 'npm test', 'npm run *'],
          denyCommands: ['git push *', 'rm -rf *', 'curl *', 'wget *'],
          network: 'deny',
        },
        git: {
          branchPrefix: 'orchestra/',
          keepBranches: true,
          defaultOnApprove: 'keep_branch',
          ...(opts.git ?? {}),
        },
      },
      null,
      2,
    )}\n`,
  );
  trustRepoAgent({ repoPath, homeDir: home });
}

const TERMINAL: ReadonlySet<TaskState> = new Set(['completed', 'failed', 'cancelled']);

export async function startCoreHarness(opts: HarnessOptions): Promise<CoreHarness> {
  const parent = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-e2e-')));
  const home = path.join(parent, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const repo = makeSampleRepo();
  writeCoreConfig(repo.path, home, opts);

  const prevHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = home;

  const client = await connectOrSpawn(repo.path, {
    clientName: 'e2e-core',
    // 30 s was not always enough on a busy Windows runner (P3.13); the test timeout is 120 s.
    timeoutMs: 60_000,
    spawnCommand: {
      command: process.execPath,
      args: [
        MAIN,
        'serve',
        '--repo',
        repo.path,
        '--idle-timeout-sec',
        String(opts.idleTimeoutSec ?? 120),
      ],
    },
  });

  const harness: CoreHarness = {
      repo,
      home,
      client,
      events: [],
      scenarioCase: opts.scenarioCase,
      async cleanup() {
        try {
          await harness.client.close();
        } catch {
          // ignore
        }
        const lock = readCoreLock(repo.path);
        if (lock) {
          try {
            await killTree(lock.pid);
          } catch {
            // ignore
          }
        }
        releaseCoreLock(repo.path);
        repo.cleanup();
        if (prevHome === undefined) delete process.env.ORCHESTRA_HOME;
        else process.env.ORCHESTRA_HOME = prevHome;
        rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      },
      async waitForTaskState(taskId, states, timeoutMs = 90_000) {
        const want = new Set(states);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const detail = await harness.client.call('task.get', { taskId });
          if (want.has(detail.task.state)) return detail;
          await new Promise((r) => setTimeout(r, 150));
        }
        const detail = await harness.client.call('task.get', { taskId });
        throw new Error(
          `timeout waiting for ${states.join('|')}; state=${detail.task.state} subtasks=${JSON.stringify(
            detail.subtasks.map((s) => ({ key: s.key, state: s.state })),
          )}`,
        );
      },
      async waitForEvent(taskId, type, timeoutMs = 60_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = harness.events.find((e) => e.taskId === taskId && e.type === type);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`timeout waiting for event ${type} on ${taskId}`);
      },
      async createAndDrive(drive) {
        const { taskId } = await harness.client.call('task.create', {
          title: drive.title ?? opts.scenarioCase,
          description: drive.description ?? `e2e ${opts.scenarioCase}`,
          mode: 'auto',
          budget: drive.budget,
          models: drive.models,
        });
        await harness.client.subscribeEvents(taskId, 0);

        const mid = await harness.waitForTaskState(taskId, [
          'awaiting_user_review',
          'completed',
          'failed',
          'cancelled',
          'paused',
        ]);
        if (mid.task.state === 'awaiting_user_review') {
          await harness.client.call('review.decide', {
            taskId,
            decision: drive.decision ?? 'keep_branch',
          });
          return harness.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);
        }
        return mid;
      },
    };

    harness.client.onEvent((ev) => {
      harness.events.push(ev);
      if (ev.type === 'run.started') {
        const agentId = String((ev.payload as { agentId?: string } | undefined)?.agentId ?? '');
        if (agentId && !agentId.startsWith('mock-') && agentId !== 'nr') {
          throw new Error(
            `e2e harness refuse real agent '${agentId}' (run.started); only mock-* allowed`,
          );
        }
      }
    });
    // Catch every task's live events (CLI-driven cases included).
    await harness.client.subscribeEvents(undefined, 0);
    return harness;
  }

export { TERMINAL, MAIN };
