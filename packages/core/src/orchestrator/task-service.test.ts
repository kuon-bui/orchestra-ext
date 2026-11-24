import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCodes, OrchestraError, TASK_STATES } from '@orchestra/protocol';
import type { CoreEvent, PlanV1, ReviewV1, TaskState } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeClock } from '../../test/helpers/fake-clock.ts';
import type { FakeClock } from '../../test/helpers/fake-clock.ts';
import { createTempRepo } from '../../test/helpers/temp-repo.ts';
import type { TempRepo } from '../../test/helpers/temp-repo.ts';
import { openStore } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { createEventBus } from '../util/event-bus.ts';
import { newId } from '../util/ids.ts';
import { repoDataDir } from '../util/paths.ts';
import { WorkspaceManager } from '../workspace/workspace-manager.ts';
import type { PinContext } from './model-pins.ts';
import { TaskService } from './task-service.ts';
import type { CreateTaskInput, TaskServiceOptions } from './task-service.ts';

let home: string;
let savedHome: string | undefined;
let repo: TempRepo;
let store: Store;
let workspace: WorkspaceManager;
let clock: FakeClock;
let emitted: CoreEvent[];
let failAppends: boolean;
let failAppendType: string | undefined;
let service: TaskService;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'orchestra-tasksvc-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(home, 'home');
  repo = createTempRepo();
  store = openStore(repo.path);
  workspace = new WorkspaceManager({ repoPath: repo.path, dataDir: repoDataDir(repo.path) });
  clock = createFakeClock();
  emitted = [];
  failAppends = false;
  failAppendType = undefined;
  service = makeService();
});

afterEach(() => {
  store.close();
  repo.cleanup();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const pinContext: PinContext = {
  agents: (id) =>
    id === 'router'
      ? {
          id,
          transport: 'acp',
          command: 'router',
          roles: ['planner', 'implementer', 'reviewer'],
          maxConcurrent: 1,
        }
      : undefined,
  ids: () => ['router'],
  models: () => ['ds/a', 'cx/b'],
  requireDifferentReviewer: true,
};

function makeService(
  branchPrefix?: string,
  modelPins?: TaskServiceOptions['modelPins'],
): TaskService {
  const bus = createEventBus();
  bus.on('*', (e) => emitted.push(e));
  // Same store, but event appends can be made to fail to prove state changes roll back with them.
  const flaky: Store = {
    ...store,
    events: {
      ...store.events,
      append(event) {
        if (failAppends || event.type === failAppendType) throw new Error('append failed');
        return store.events.append(event);
      },
    },
  };
  return new TaskService({
    store: flaky,
    bus,
    clock,
    workspace,
    branchPrefix,
    modelPins: modelPins ?? (() => pinContext),
  });
}

const input = (over: Partial<CreateTaskInput> = {}): CreateTaskInput => ({
  title: 'Add login',
  description: 'Implement the login page',
  mode: 'step',
  ...over,
});

const subtaskSpec = (key: string, dependsOn: string[] = [], over: Record<string, unknown> = {}) => ({
  key,
  title: `Subtask ${key}`,
  description: `Do ${key}`,
  paths: [`src/${key}`],
  acceptance: ['it works'],
  dependsOn,
  ...over,
});

// S1 and S2 are roots, S3 needs both, S4 needs S3.
const dagPlan = (): PlanV1 => ({
  summary: 'plan',
  subtasks: [
    subtaskSpec('S1'),
    subtaskSpec('S2', [], { preferredAgent: 'claude' }),
    subtaskSpec('S3', ['S1', 'S2']),
    subtaskSpec('S4', ['S3']),
  ],
});

async function taskAwaitingApproval(plan: PlanV1 = dagPlan()) {
  const task = await service.createTask(input());
  await service.transitionTask(task.id, 'planning');
  await service.savePlan(task.id, plan, 'planner');
  await service.transitionTask(task.id, 'awaiting_plan_approval');
  return task;
}

async function approvedTask() {
  const task = await taskAwaitingApproval();
  await service.approvePlan(task.id, 1);
  const byKey = new Map(service.getTask(task.id).subtasks.map((s) => [s.key, s]));
  return { task, subtask: (key: string) => byKey.get(key)!.id };
}

const stored = (taskId: string) => store.events.since(0, taskId);
const types = (events: CoreEvent[]) => events.map((e) => e.type);

async function rejection(promise: Promise<unknown>): Promise<OrchestraError> {
  const err: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrchestraError);
  return err as OrchestraError;
}

describe('createTask', () => {
  it('records HEAD as base commit, creates the integration branch and a draft task with its event', async () => {
    const head = repo.git(['rev-parse', 'HEAD']);
    const task = await service.createTask(
      input({ scope: ['src'], budget: { maxUsd: 5 }, plannerAgent: 'claude' }),
    );

    expect(task).toMatchObject({
      title: 'Add login',
      description: 'Implement the login page',
      state: 'draft',
      mode: 'step',
      baseCommit: head,
      integrationBranch: `orchestra/${task.id}`,
      scope: ['src'],
      budget: { maxUsd: 5 },
      plannerAgent: 'claude',
      createdAt: clock.now(),
    });
    expect(repo.git(['rev-parse', task.integrationBranch])).toBe(head);
    expect(service.getTask(task.id).task).toEqual(task);
    expect(service.getTask(task.id, { progress: true }).task).toEqual({
      ...task,
      progress: { step: 'plan', subtasks: [] },
    });

    const [created, ...rest] = stored(task.id);
    expect(rest).toEqual([]);
    expect(created).toMatchObject({
      type: 'task.created',
      payload: { baseCommit: head, integrationBranch: task.integrationBranch, plannerAgent: 'claude' },
    });
    expect(emitted).toEqual([created]);
  });

  it('honours a custom branch prefix', async () => {
    service = makeService('work/');
    const task = await service.createTask(input());
    expect(task.integrationBranch).toBe(`work/${task.id}`);
    expect(await workspace.branchExists(task.integrationBranch)).toBe(true);
  });

  it('is idempotent on clientRequestId and does not touch git again', async () => {
    const first = await service.createTask(input({ clientRequestId: 'req-1' }));
    const headSpy = vi.spyOn(workspace, 'headCommit');
    const branchSpy = vi.spyOn(workspace, 'createBranch');

    const again = await service.createTask(input({ clientRequestId: 'req-1', title: 'different' }));

    expect(again).toEqual(first);
    expect(headSpy).not.toHaveBeenCalled();
    expect(branchSpy).not.toHaveBeenCalled();
    expect(store.tasks.list()).toHaveLength(1);
    expect(types(stored(first.id))).toEqual(['task.created']);
  });

  it('collapses concurrent requests with the same clientRequestId into one task', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.createTask(input({ clientRequestId: 'same' }))),
    );
    expect(new Set(results.map((t) => t.id)).size).toBe(1);
    expect(store.tasks.list()).toHaveLength(1);
    expect(repo.git(['branch', '--list', 'orchestra/*']).split('\n')).toHaveLength(1);
  });

  it('creates distinct tasks without a clientRequestId', async () => {
    const a = await service.createTask(input());
    const b = await service.createTask(input());
    expect(a.id).not.toBe(b.id);
  });

  it('stores resolved pins; invalid pins create no task', async () => {
    const task = await service.createTask(
      input({ models: { all: { model: 'ds/a' }, review: { model: 'cx/b' } } }),
    );

    const expected = {
      plan: { agent: 'router', model: 'ds/a' },
      implement: { agent: 'router', model: 'ds/a' },
      fix: { model: 'ds/a' },
      integrate_fix: { agent: 'router', model: 'ds/a' },
      review: { agent: 'router', model: 'cx/b' },
    };
    expect(task.models).toEqual(expected);
    expect(store.tasks.get(task.id)?.models).toEqual(expected);
    expect(service.getTask(task.id).task.models).toEqual(expected);

    const branchSpy = vi.spyOn(workspace, 'createBranch');
    const err = await rejection(service.createTask(input({ models: { implement: { model: 'ds/typo' } } })));
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('unknown model "ds/typo"');
    expect(store.tasks.list()).toHaveLength(1);
    expect(branchSpy).not.toHaveBeenCalled();
    expect(repo.git(['branch', '--list', 'orchestra/*']).split('\n')).toHaveLength(1);
  });

  it('stores no pins for a task created without them', async () => {
    const task = await service.createTask(input());
    expect(task.models).toBeUndefined();
    expect(service.getTask(task.id).task.models).toBeUndefined();
  });

  it('returns the existing task for a repeated clientRequestId without validating the pins again', async () => {
    const first = await service.createTask(
      input({ clientRequestId: 'pins-1', models: { implement: { model: 'ds/a' } } }),
    );
    const again = await service.createTask(
      input({ clientRequestId: 'pins-1', models: { implement: { model: 'ds/typo' } } }),
    );
    expect(again).toEqual(first);
  });

  it('removes the branch again when the task cannot be stored', async () => {
    failAppends = true;
    await expect(service.createTask(input())).rejects.toThrow('append failed');
    expect(store.tasks.list()).toEqual([]);
    expect(repo.git(['branch', '--list', 'orchestra/*'])).toBe('');
    expect(emitted).toEqual([]);
  });

  it('rejects a plan pin whose agent differs from plannerAgent', async () => {
    const err = await rejection(
      service.createTask(
        input({ plannerAgent: 'other', models: { plan: { agent: 'router', model: 'ds/a' } } }),
      ),
    );
    expect(err.code).toBe(ErrorCodes.InvalidParams);
    expect(err.message).toBe('plan pin agent "router" differs from plannerAgent "other"');
    expect(store.tasks.list()).toHaveLength(0);
  });

  it('rejects a plannerAgent that is unknown or lacks the planner role before any side effect', async () => {
    const roleCtx: PinContext = {
      ...pinContext,
      agents: (id) =>
        id === 'worker'
          ? { id, transport: 'headless', command: 'worker', roles: ['reviewer'], maxConcurrent: 1 }
          : pinContext.agents(id),
    };
    const svc = makeService(undefined, () => roleCtx);
    for (const agentId of ['worker', 'ghost']) {
      const err = await rejection(svc.createTask(input({ plannerAgent: agentId })));
      expect(err.code).toBe(ErrorCodes.InvalidParams);
      expect(err.data).toEqual({ agentId, role: 'planner' });
      expect(err.message).toBe(`agent ${agentId} cannot plan tasks: it is unknown or lacks the planner role`);
    }
    expect(store.tasks.list()).toHaveLength(0);
    expect(repo.git(['branch', '--list', 'orchestra/*'])).toBe('');
  });

  it('accepts a plan pin equal to plannerAgent', async () => {
    const task = await service.createTask(
      input({ plannerAgent: 'router', models: { plan: { agent: 'router', model: 'ds/a' } } }),
    );
    expect(task.plannerAgent).toBe('router');
    expect(task.models?.plan).toEqual({ agent: 'router', model: 'ds/a' });
  });

  it('a model-only plan pin resolves to plannerAgent', async () => {
    const twoPlanners: PinContext = {
      agents: (id) =>
        id === 'router' || id === 'claude'
          ? {
              id,
              transport: 'acp',
              command: id,
              roles: ['planner', 'implementer', 'reviewer'],
              maxConcurrent: 1,
            }
          : undefined,
      ids: () => ['router', 'claude'],
      models: () => ['ds/a', 'cx/b'],
      requireDifferentReviewer: true,
    };
    const svc = makeService(undefined, () => twoPlanners);
    const task = await svc.createTask(input({ plannerAgent: 'router', models: { plan: { model: 'ds/a' } } }));
    expect(task.plannerAgent).toBe('router');
    expect(task.models?.plan).toEqual({ agent: 'router', model: 'ds/a' });
  });

  it('awaits an async pin context before validating', async () => {
    const asyncService = makeService(undefined, async () => {
      await Promise.resolve();
      return pinContext;
    });
    const task = await asyncService.createTask(
      input({ models: { implement: { model: 'ds/a' } } }),
    );
    expect(task.models?.implement).toEqual({ agent: 'router', model: 'ds/a' });
  });

  it('does not ask for the pin context when no pins are given', async () => {
    const provider = vi.fn();
    const noPinService = makeService(undefined, provider);
    await noPinService.createTask(input());
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('transitionTask', () => {
  it('walks the happy path, appending one state_changed event per step and emitting after commit', async () => {
    const task = await service.createTask(input());
    const path: TaskState[] = [
      'planning',
      'awaiting_plan_approval',
      'running',
      'integrating',
      'awaiting_user_review',
      'completed',
    ];
    let from: TaskState = 'draft';
    for (const to of path) {
      clock.advance(10);
      const updated = await service.transitionTask(task.id, to, `to ${to}`, { note: 1 });
      expect(updated).toMatchObject({ state: to, updatedAt: clock.now() });
      const last = stored(task.id).at(-1)!;
      expect(last).toMatchObject({
        type: 'task.state_changed',
        ts: clock.now(),
        payload: { from, to, reason: `to ${to}`, note: 1 },
      });
      expect(emitted.at(-1)).toEqual(last);
      from = to;
    }
    expect(service.getTask(task.id).task.state).toBe('completed');
    expect(emitted).toEqual(stored(task.id));
  });

  it('supports the loops back to running', async () => {
    const task = await service.createTask(input());
    for (const to of ['planning', 'awaiting_plan_approval', 'running', 'integrating'] as const) {
      await service.transitionTask(task.id, to);
    }
    await service.transitionTask(task.id, 'running', 'verify failed');
    await service.transitionTask(task.id, 'integrating');
    await service.transitionTask(task.id, 'awaiting_user_review');
    await service.transitionTask(task.id, 'running', 'request changes');
    expect(service.getTask(task.id).task.state).toBe('running');
  });

  it('rejects an illegal transition with InvalidState and leaves no trace', async () => {
    const task = await service.createTask(input());
    emitted.length = 0;
    const err = await rejection(service.transitionTask(task.id, 'running'));
    expect(err.code).toBe(ErrorCodes.InvalidState);
    expect(service.getTask(task.id).task.state).toBe('draft');
    expect(types(stored(task.id))).toEqual(['task.created']);
    expect(emitted).toEqual([]);
  });

  it('rejects every move out of a terminal state', async () => {
    const task = await service.createTask(input());
    await service.transitionTask(task.id, 'cancelled');
    for (const to of TASK_STATES) {
      expect((await rejection(service.transitionTask(task.id, to))).code).toBe(ErrorCodes.InvalidState);
    }
  });

  it('answers NotFound for an unknown task', async () => {
    expect((await rejection(service.transitionTask('nope', 'planning'))).code).toBe(ErrorCodes.NotFound);
  });

  it('rolls the state change back when the event cannot be appended', async () => {
    const task = await service.createTask(input());
    emitted.length = 0;
    failAppends = true;
    await expect(service.transitionTask(task.id, 'planning')).rejects.toThrow('append failed');
    failAppends = false;

    expect(service.getTask(task.id).task).toMatchObject({ state: 'draft', updatedAt: task.updatedAt });
    expect(types(stored(task.id))).toEqual(['task.created']);
    expect(emitted).toEqual([]);
    await expect(service.transitionTask(task.id, 'planning')).resolves.toMatchObject({ state: 'planning' });
  });

  it('serialises 50 concurrent transitions of one task and its subtasks into a consistent event log', async () => {
    const { task, subtask } = await approvedTask();
    const s1 = subtask('S1');
    store.events.append({ taskId: task.id, type: 'run.started', ts: 0, payload: null });
    const firstSeq = store.events.lastSeq();

    // Valid only when applied in call order, one after the other: pause/resume 20 times on the task,
    // and in_progress/ready flips on a subtask in between.
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      calls.push(service.transitionTask(task.id, 'paused', `p${i}`));
      calls.push(service.transitionTask(task.id, 'running', `r${i}`));
      if (i < 10) {
        calls.push(service.transitionSubtask(s1, 'in_progress', `i${i}`));
        calls.push(service.transitionSubtask(s1, 'ready', `y${i}`));
      }
    }
    expect(calls).toHaveLength(60);
    await Promise.all(calls);

    const events = store.events.since(firstSeq, task.id);
    expect(events).toHaveLength(60);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 60 }, (_, i) => firstSeq + 1 + i));
    const chain = (type: string, start: string) => {
      let at = start;
      for (const e of events.filter((x) => x.type === type)) {
        const p = e.payload as { from: string; to: string };
        expect(p.from).toBe(at);
        at = p.to;
      }
      return at;
    };
    expect(chain('task.state_changed', 'running')).toBe('running');
    expect(chain('subtask.state_changed', 'ready')).toBe('ready');
    expect(emitted.slice(-60).map((e) => e.seq)).toEqual(events.map((e) => e.seq));
  });

  describe('pausing', () => {
    it('remembers the state it paused from and only resumes there', async () => {
      const task = await service.createTask(input());
      await service.transitionTask(task.id, 'planning');

      await service.transitionTask(task.id, 'paused', 'budget exceeded');
      expect(store.tasks.get(task.id)?.pausedFrom).toBe('planning');
      expect(stored(task.id).at(-1)?.payload).toMatchObject({
        from: 'planning',
        to: 'paused',
        pausedFrom: 'planning',
        reason: 'budget exceeded',
      });

      expect((await rejection(service.transitionTask(task.id, 'running'))).code).toBe(
        ErrorCodes.InvalidState,
      );
      expect((await rejection(service.transitionTask(task.id, 'paused'))).code).toBe(ErrorCodes.InvalidState);
      expect(service.getTask(task.id).task.state).toBe('paused');

      await service.transitionTask(task.id, 'planning', 'resumed');
      expect(store.tasks.get(task.id)).toMatchObject({ state: 'planning' });
      expect(store.tasks.get(task.id)?.pausedFrom).toBeUndefined();
    });

    it('can be cancelled or failed while paused', async () => {
      for (const to of ['cancelled', 'failed'] as const) {
        const task = await service.createTask(input());
        await service.transitionTask(task.id, 'paused');
        await expect(service.transitionTask(task.id, to)).resolves.toMatchObject({ state: to });
        expect(store.tasks.get(task.id)?.pausedFrom).toBeUndefined();
      }
    });

    it('pauses from every non-terminal state and resumes into it', async () => {
      const resumable: TaskState[] = [
        'draft',
        'planning',
        'awaiting_plan_approval',
        'running',
        'integrating',
        'awaiting_user_review',
      ];
      for (const state of resumable) {
        const task = await service.createTask(input());
        store.tasks.update(task.id, { state });
        await service.transitionTask(task.id, 'paused');
        await expect(service.transitionTask(task.id, state)).resolves.toMatchObject({ state });
      }
    });

    it('does not leak pausedFrom or clientRequestId into task records', async () => {
      const task = await service.createTask(input({ clientRequestId: 'x' }));
      const paused = await service.transitionTask(task.id, 'paused');
      for (const record of [task, paused, service.getTask(task.id).task, service.listTasks().items[0]!]) {
        expect(record).not.toHaveProperty('clientRequestId');
        expect(record).not.toHaveProperty('pausedFrom');
      }
    });
  });
});

describe('failing and continuing', () => {
  async function runningTask() {
    const task = await service.createTask(input());
    for (const to of ['planning', 'awaiting_plan_approval', 'running'] as const) {
      await service.transitionTask(task.id, to);
    }
    return task;
  }

  // Four independent subtasks, all `ready` in a `running` task: interrupted work had its dependencies merged.
  async function parallelTask() {
    const task = await taskAwaitingApproval({
      summary: 'plan',
      subtasks: ['S1', 'S2', 'S3', 'S4'].map((key) => subtaskSpec(key)),
    });
    await service.approvePlan(task.id, 1);
    const byKey = new Map(service.getTask(task.id).subtasks.map((s) => [s.key, s]));
    return { task, subtask: (key: string) => byKey.get(key)!.id };
  }

  const revived = (taskId: string, subtaskId: string) =>
    stored(taskId).filter(
      (e) =>
        e.type === 'subtask.state_changed' &&
        (e.payload as { subtaskId: string; reason?: string }).subtaskId === subtaskId &&
        (e.payload as { reason?: string }).reason === 'revived on continue',
    );

  it('records failedFrom and failedReason when a running task fails', async () => {
    const task = await runningTask();
    const failed = await service.transitionTask(task.id, 'failed', 'main_repo_modified');
    expect(failed).toMatchObject({
      state: 'failed',
      failedFrom: 'running',
      failedReason: 'main_repo_modified',
    });
    expect(service.getTask(task.id).task).toMatchObject({
      failedFrom: 'running',
      failedReason: 'main_repo_modified',
    });
    expect(service.listTasks().items[0]).toMatchObject({ failedFrom: 'running' });
    expect(service.failedFromOf(task.id)).toBe('running');
  });

  it('records pausedFrom as failedFrom when a paused task fails', async () => {
    const task = await runningTask();
    await service.transitionTask(task.id, 'paused', 'budget exceeded');
    await service.transitionTask(task.id, 'failed', 'orchestrator_error');
    expect(service.getTask(task.id).task).toMatchObject({
      state: 'failed',
      failedFrom: 'running',
      failedReason: 'orchestrator_error',
    });
  });

  it('derives failedFrom for a legacy failed task', async () => {
    const legacy = (id: string, from: TaskState, viaPause: boolean) => {
      store.tasks.insert({
        id,
        title: 'old',
        description: 'd',
        state: 'failed',
        mode: 'auto',
        baseCommit: 'c1',
        integrationBranch: `orchestra/${id}`,
        createdAt: 1,
        updatedAt: 1,
      });
      const change = (payload: Record<string, unknown>) =>
        store.events.append({ taskId: id, type: 'task.state_changed', ts: 1, payload });
      if (viaPause) {
        change({ from, to: 'paused', pausedFrom: from, reason: 'budget exceeded' });
        change({ from: 'paused', to: 'failed', reason: 'orchestrator_error' });
      } else {
        change({ from: 'awaiting_plan_approval', to: from, reason: 'plan approved' });
        change({ from, to: 'failed', reason: 'main_repo_modified' });
      }
    };
    legacy('t-direct', 'running', false);
    legacy('t-paused', 'running', true);
    expect(store.db.sqlite.prepare('SELECT failed_from FROM tasks WHERE id = ?').get('t-direct')).toEqual({
      failed_from: null,
    });

    expect(service.getTask('t-direct').task).toMatchObject({
      failedFrom: 'running',
      failedReason: 'main_repo_modified',
    });
    expect(service.getTask('t-paused').task).toMatchObject({
      failedFrom: 'running',
      failedReason: 'orchestrator_error',
    });
    expect(service.failedFromOf('t-paused')).toBe('running');
    const listed = new Map(service.listTasks().items.map((t) => [t.id, t]));
    expect(listed.get('t-direct')).toMatchObject({ failedFrom: 'running' });

    await expect(service.continueTask('t-paused')).resolves.toMatchObject({ state: 'running' });
  });

  it('listing legacy failed tasks reads events once', () => {
    for (let i = 0; i < 5; i++) {
      const id = `t-legacy-${i}`;
      store.tasks.insert({
        id,
        title: 'old',
        description: 'd',
        state: 'failed',
        mode: 'auto',
        baseCommit: 'c1',
        integrationBranch: `orchestra/${id}`,
        createdAt: 1 + i,
        updatedAt: 1 + i,
      });
      const change = (payload: Record<string, unknown>) =>
        store.events.append({ taskId: id, type: 'task.state_changed', ts: 1, payload });
      if (i % 2 === 0) {
        change({ from: 'running', to: 'paused', pausedFrom: 'running', reason: 'budget exceeded' });
        change({ from: 'paused', to: 'failed', reason: `orchestrator_error ${i}` });
      } else {
        change({ from: 'awaiting_plan_approval', to: 'running', reason: 'plan approved' });
        change({ from: 'running', to: 'failed', reason: `main_repo_modified ${i}` });
      }
    }
    // A stored failure (nothing to derive) and a non-failed task are not part of the events query.
    store.tasks.insert({
      id: 't-stored',
      title: 'new',
      description: 'd',
      state: 'failed',
      mode: 'auto',
      baseCommit: 'c1',
      integrationBranch: 'orchestra/t-stored',
      failedFrom: 'running',
      failedReason: 'stored',
      createdAt: 10,
      updatedAt: 10,
    });
    expect(
      store.db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks WHERE failed_from IS NULL').get(),
    ).toEqual({ n: 5 });

    const expected = new Map(
      [0, 1, 2, 3, 4].map((i) => [`t-legacy-${i}`, service.getTask(`t-legacy-${i}`).task]),
    );
    const prepare = vi.spyOn(store.db.sqlite, 'prepare');
    const { items } = service.listTasks();
    const eventReads = prepare.mock.calls.filter(([sql]) => String(sql).includes('FROM events'));
    prepare.mockRestore();

    expect(eventReads).toHaveLength(1);
    expect(items).toHaveLength(6);
    for (const [id, task] of expected) {
      const item = items.find((t) => t.id === id)!;
      expect(item.failedFrom).toBe('running');
      expect(item.failedReason).toBe(task.failedReason);
      expect(item.failedFrom).toBe(task.failedFrom);
    }
    expect(items.find((t) => t.id === 't-stored')).toMatchObject({ failedFrom: 'running', failedReason: 'stored' });
  });

  it('continueTask returns a failed task to failedFrom', async () => {
    const task = await runningTask();
    await service.transitionTask(task.id, 'failed', 'main_repo_modified', { changedFiles: ['README.md'] });
    clock.advance(10);

    const continued = await service.continueTask(task.id, {
      client: { clientKind: 'ide', clientName: 'vscode' },
    });
    expect(continued).toMatchObject({ state: 'running', updatedAt: clock.now() });
    expect(continued).not.toHaveProperty('failedFrom');
    expect(continued).not.toHaveProperty('failedReason');
    expect(service.getTask(task.id).task).not.toHaveProperty('failedFrom');
    expect(
      store.db.sqlite.prepare('SELECT failed_from, failed_reason FROM tasks WHERE id = ?').get(task.id),
    ).toEqual({ failed_from: null, failed_reason: null });

    const last = stored(task.id).at(-1)!;
    expect(last).toMatchObject({
      type: 'task.state_changed',
      payload: {
        from: 'failed',
        to: 'running',
        reason: 'user continue',
        failedReason: 'main_repo_modified',
        clientKind: 'ide',
        clientName: 'vscode',
      },
    });
    expect(emitted.at(-1)).toEqual(last);
  });

  it('continueTask revives interrupted subtasks only', async () => {
    const { task, subtask } = await parallelTask();
    for (const to of ['in_progress', 'in_review', 'approved', 'merged'] as const) {
      await service.transitionSubtask(subtask('S1'), to);
    }
    await service.transitionSubtask(subtask('S3'), 'failed', 'main_repo_modified');
    await service.transitionSubtask(subtask('S4'), 'failed', 'agent crashed');
    await service.transitionTask(task.id, 'failed', 'main_repo_modified');
    await service.transitionSubtask(subtask('S2'), 'cancelled', 'task failed');

    await service.continueTask(task.id);
    const states = new Map(service.getTask(task.id).subtasks.map((s) => [s.key, s.state]));
    expect(Object.fromEntries(states)).toEqual({ S1: 'merged', S2: 'ready', S3: 'ready', S4: 'failed' });
    expect(revived(task.id, subtask('S2'))).toHaveLength(1);
    expect(revived(task.id, subtask('S2'))[0]!.payload).toMatchObject({ from: 'cancelled', to: 'ready' });
    expect(revived(task.id, subtask('S3'))[0]!.payload).toMatchObject({ from: 'failed', to: 'ready' });
    expect(revived(task.id, subtask('S1'))).toHaveLength(0);
    expect(revived(task.id, subtask('S4'))).toHaveLength(0);
    // The subtasks are fixed before the task moves: the task event comes last.
    expect(stored(task.id).at(-1)?.payload).toMatchObject({ from: 'failed', to: 'running' });
  });

  it('continueTask revives subtasks left in_progress or in_review, and cancelled by a task end', async () => {
    const { task, subtask } = await parallelTask();
    await service.transitionSubtask(subtask('S1'), 'in_progress');
    await service.transitionSubtask(subtask('S2'), 'in_progress');
    await service.transitionSubtask(subtask('S2'), 'in_review');
    await service.transitionSubtask(subtask('S3'), 'cancelled', 'task ended');
    await service.transitionSubtask(subtask('S4'), 'cancelled', 'user cancelled');
    await service.transitionTask(task.id, 'failed', 'orchestrator_error');

    await service.continueTask(task.id);
    const states = new Map(service.getTask(task.id).subtasks.map((s) => [s.key, s.state]));
    expect(Object.fromEntries(states)).toEqual({ S1: 'ready', S2: 'ready', S3: 'ready', S4: 'cancelled' });
  });

  it('continueTask refuses a task that is not failed', async () => {
    const task = await runningTask();
    emitted.length = 0;
    expect((await rejection(service.continueTask(task.id))).code).toBe(ErrorCodes.InvalidState);
    expect((await rejection(service.continueTask('nope'))).code).toBe(ErrorCodes.NotFound);
    expect(emitted).toEqual([]);
  });

  it('continueTask refuses a failed task whose failedFrom is unknown', async () => {
    const task = await service.createTask(input());
    store.tasks.update(task.id, { state: 'failed' });
    expect(service.failedFromOf(task.id)).toBeUndefined();
    expect((await rejection(service.continueTask(task.id))).code).toBe(ErrorCodes.InvalidState);
  });

  it('two concurrent continueTask calls: one wins', async () => {
    const { task, subtask } = await parallelTask();
    await service.transitionTask(task.id, 'failed', 'main_repo_modified');
    await service.transitionSubtask(subtask('S2'), 'cancelled', 'task failed');

    const results = await Promise.allSettled([service.continueTask(task.id), service.continueTask(task.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as OrchestraError).code).toBe(ErrorCodes.InvalidState);
    expect(revived(task.id, subtask('S2'))).toHaveLength(1);
  });

  it('transitionTask cannot leave failed', async () => {
    const task = await runningTask();
    await service.transitionTask(task.id, 'failed', 'main_repo_modified');
    for (const to of TASK_STATES) {
      expect((await rejection(service.transitionTask(task.id, to))).code).toBe(ErrorCodes.InvalidState);
    }
    expect(service.getTask(task.id).task.state).toBe('failed');
  });

  it('continueTask merges budget, plannerAgent and models', async () => {
    const task = await service.createTask(
      input({ budget: { maxUsd: 1, maxTokens: 100 }, models: { implement: { model: 'ds/a' } } }),
    );
    await service.transitionTask(task.id, 'planning');
    await service.transitionTask(task.id, 'failed', 'planning failed');

    const continued = await service.continueTask(task.id, {
      budget: { maxUsd: 5 },
      plannerAgent: 'router',
      models: { plan: { agent: 'router', model: 'cx/b' } },
    });
    expect(continued.state).toBe('planning');
    const expected = {
      budget: { maxUsd: 5, maxTokens: 100 },
      plannerAgent: 'router',
      models: {
        implement: { agent: 'router', model: 'ds/a' },
        plan: { agent: 'router', model: 'cx/b' },
      },
    };
    expect(continued).toMatchObject(expected);
    expect(store.tasks.get(task.id)).toMatchObject(expected);
  });

  it('continueTask with only a new plannerAgent drops the plan pin of the old planner', async () => {
    const task = await service.createTask(
      input({
        plannerAgent: 'router',
        models: { plan: { model: 'cx/b' }, implement: { model: 'ds/a' } },
      }),
    );
    expect(store.tasks.get(task.id)?.models?.plan).toEqual({ agent: 'router', model: 'cx/b' });
    await service.transitionTask(task.id, 'planning');
    await service.transitionTask(task.id, 'failed', 'planning failed');

    const continued = await service.continueTask(task.id, { plannerAgent: 'other' });
    expect(continued.state).toBe('planning');
    const row = store.tasks.get(task.id)!;
    expect(row.plannerAgent).toBe('other');
    expect(row.models).toEqual({ implement: { agent: 'router', model: 'ds/a' } });
  });

  it('continueTask keeps the plan pin when the planner it names stays', async () => {
    const task = await service.createTask(input({ plannerAgent: 'router', models: { plan: { model: 'cx/b' } } }));
    await service.transitionTask(task.id, 'planning');
    await service.transitionTask(task.id, 'failed', 'planning failed');

    await service.continueTask(task.id, { plannerAgent: 'router' });
    expect(store.tasks.get(task.id)?.models).toEqual({ plan: { agent: 'router', model: 'cx/b' } });
  });

  describe('clearModels', () => {
    async function failedWithPins(over: Partial<CreateTaskInput> = {}) {
      const task = await service.createTask(
        input({ models: { implement: { model: 'ds/a' }, review: { model: 'cx/b' } }, ...over }),
      );
      await service.transitionTask(task.id, 'planning');
      await service.transitionTask(task.id, 'failed', 'planning failed');
      return task;
    }
    const continueEvent = (taskId: string) =>
      stored(taskId)
        .filter((e) => e.type === 'task.state_changed')
        .at(-1)!;

    it('removes the pins of the listed kinds and records it in the continue event', async () => {
      const task = await failedWithPins();
      const continued = await service.continueTask(task.id, { clearModels: ['review'] });
      expect(store.tasks.get(task.id)?.models).toEqual({ implement: { agent: 'router', model: 'ds/a' } });
      expect(continued.models).toEqual({ implement: { agent: 'router', model: 'ds/a' } });
      expect(continueEvent(task.id).payload).toMatchObject({ reason: 'user continue', clearedModels: ['review'] });
    });

    it('clears before merging, so a new pin for another kind is added', async () => {
      const task = await failedWithPins();
      await service.continueTask(task.id, {
        clearModels: ['review'],
        models: { fix: { agent: 'router', model: 'cx/b' } },
      });
      expect(store.tasks.get(task.id)?.models).toEqual({
        implement: { agent: 'router', model: 'ds/a' },
        fix: { agent: 'router', model: 'cx/b' },
      });
    });

    it('refuses a kind that is also in models, changing nothing', async () => {
      const task = await failedWithPins();
      const err = await rejection(
        service.continueTask(task.id, {
          clearModels: ['review'],
          models: { review: { agent: 'router', model: 'ds/a' } },
        }),
      );
      expect(err).toMatchObject({ code: ErrorCodes.InvalidParams, data: { kinds: ['review'] } });
      expect(service.getTask(task.id).task.state).toBe('failed');
      expect(store.tasks.get(task.id)?.models).toEqual({
        implement: { agent: 'router', model: 'ds/a' },
        review: { agent: 'router', model: 'cx/b' },
      });
    });

    it('refuses a kind that is not a run kind', async () => {
      const task = await failedWithPins();
      const err = await rejection(service.continueTask(task.id, { clearModels: ['bogus'] as never }));
      expect(err).toMatchObject({ code: ErrorCodes.InvalidParams, data: { kinds: ['bogus'] } });
      expect(service.getTask(task.id).task.state).toBe('failed');
    });

    it('clearing the plan pin with a new plannerAgent leaves no plan pin', async () => {
      const task = await failedWithPins({ plannerAgent: 'router', models: { plan: { model: 'cx/b' } } });
      await service.continueTask(task.id, { plannerAgent: 'other', clearModels: ['plan'] });
      const row = store.tasks.get(task.id)!;
      expect(row.plannerAgent).toBe('other');
      expect(row.models ?? {}).not.toHaveProperty('plan');
      expect(continueEvent(task.id).payload).toMatchObject({ clearedModels: ['plan'] });
    });

    it('a kind without a pin is not an error and leaves no trace', async () => {
      const task = await failedWithPins();
      await service.continueTask(task.id, { clearModels: ['fix', 'plan'] });
      expect(store.tasks.get(task.id)?.models).toEqual({
        implement: { agent: 'router', model: 'ds/a' },
        review: { agent: 'router', model: 'cx/b' },
      });
      expect(continueEvent(task.id).payload).not.toHaveProperty('clearedModels');
    });

    it('lists only the kinds that were actually removed', async () => {
      const task = await failedWithPins();
      await service.continueTask(task.id, { clearModels: ['fix', 'implement', 'review'] });
      expect(store.tasks.get(task.id)?.models ?? {}).toEqual({});
      expect(continueEvent(task.id).payload).toMatchObject({ clearedModels: ['implement', 'review'] });
    });
  });

  it('resolveTaskPins refuses a new plan pin that names another agent than plannerAgent', async () => {
    const err = await rejection(service.resolveTaskPins({ plan: { agent: 'router', model: 'cx/b' } }, 'other'));
    expect(err).toMatchObject({
      code: ErrorCodes.InvalidParams,
      data: { pinAgent: 'router', plannerAgent: 'other' },
    });
    await expect(service.resolveTaskPins({ plan: { model: 'cx/b' } }, 'router')).resolves.toEqual({
      plan: { agent: 'router', model: 'cx/b' },
    });
  });
});

describe('transitionSubtask', () => {
  it('moves a subtask through its life and records subtask.state_changed events', async () => {
    const { task, subtask } = await approvedTask();
    const id = subtask('S1');
    const steps = [
      'in_progress',
      'in_review',
      'changes_requested',
      'in_progress',
      'in_review',
      'approved',
      'merged',
    ] as const;
    for (const to of steps) {
      const updated = await service.transitionSubtask(id, to, 'step', { runId: 'R' });
      expect(updated.state).toBe(to);
      expect(stored(task.id).at(-1)).toMatchObject({
        type: 'subtask.state_changed',
        payload: { subtaskId: id, key: 'S1', to, reason: 'step', runId: 'R' },
      });
      expect(emitted.at(-1)).toEqual(stored(task.id).at(-1));
    }
  });

  it('supports reassignment, retry after block and merge-conflict fixes', async () => {
    const { subtask } = await approvedTask();
    const id = subtask('S1');
    await service.transitionSubtask(id, 'in_progress');
    await service.transitionSubtask(id, 'ready', 'agent unavailable');
    await service.transitionSubtask(id, 'in_progress');
    await service.transitionSubtask(id, 'in_review');
    await service.transitionSubtask(id, 'blocked', 'rounds exhausted');
    await service.transitionSubtask(id, 'ready', 'user retry');
    await service.transitionSubtask(id, 'in_progress');
    await service.transitionSubtask(id, 'in_review');
    await service.transitionSubtask(id, 'approved');
    await expect(service.transitionSubtask(id, 'in_progress', 'merge conflict')).resolves.toMatchObject({
      state: 'in_progress',
    });
  });

  it('rejects illegal transitions and unknown subtasks', async () => {
    const { task, subtask } = await approvedTask();
    const before = stored(task.id).length;
    expect((await rejection(service.transitionSubtask(subtask('S3'), 'in_progress'))).code).toBe(
      ErrorCodes.InvalidState,
    );
    expect((await rejection(service.transitionSubtask(subtask('S1'), 'merged'))).code).toBe(
      ErrorCodes.InvalidState,
    );
    expect((await rejection(service.transitionSubtask('nope', 'ready'))).code).toBe(ErrorCodes.NotFound);
    expect(stored(task.id)).toHaveLength(before);
  });

  it('updateSubtask writes the working fields without a state change or an event', async () => {
    const { task, subtask } = await approvedTask();
    const before = stored(task.id).length;
    const report = { status: 'done' as const, summary: 's', changedFiles: [] };
    const updated = await service.updateSubtask(subtask('S1'), {
      assignedAgent: 'codex',
      worktreePath: '/wt',
      headCommit: 'abc',
      report,
    });
    expect(updated).toMatchObject({ state: 'ready', assignedAgent: 'codex', worktreePath: '/wt', report });
    expect(stored(task.id)).toHaveLength(before);
    expect((await rejection(service.updateSubtask('nope', { headCommit: 'x' }))).code).toBe(
      ErrorCodes.NotFound,
    );
  });

  it('rolls back with its event', async () => {
    const { task, subtask } = await approvedTask();
    const before = stored(task.id).length;
    failAppends = true;
    await expect(service.transitionSubtask(subtask('S1'), 'in_progress')).rejects.toThrow('append failed');
    failAppends = false;
    expect(store.subtasks.get(subtask('S1'))?.state).toBe('ready');
    expect(stored(task.id)).toHaveLength(before);
  });
});

describe('savePlan', () => {
  it('versions plans, superseding the previous proposed one', async () => {
    const task = await service.createTask(input());
    const v1 = await service.savePlan(task.id, dagPlan(), 'planner');
    const v2 = await service.savePlan(task.id, dagPlan(), 'user', 1);
    const v3 = await service.savePlan(task.id, dagPlan(), 'user', 2);

    expect([v1.version, v2.version, v3.version]).toEqual([1, 2, 3]);
    expect(service.getTask(task.id).plans.map((p) => [p.version, p.status, p.authorAgent])).toEqual([
      [1, 'superseded', 'planner'],
      [2, 'superseded', 'user'],
      [3, 'proposed', 'user'],
    ]);
    const proposed = stored(task.id).filter((e) => e.type === 'plan.proposed');
    expect(proposed.map((e) => e.payload)).toEqual([
      { planId: v1.id, version: 1, authorAgent: 'planner' },
      { planId: v2.id, version: 2, authorAgent: 'user' },
      { planId: v3.id, version: 3, authorAgent: 'user' },
    ]);
    expect(emitted.filter((e) => e.type === 'plan.proposed')).toHaveLength(3);
  });

  it('keeps validation warnings in the plan.proposed payload', async () => {
    const task = await service.createTask(input());
    const warnings = { overlaps: [{ a: 'S1', b: 'S2', paths: ['src/**'] }] };
    const plan = await service.savePlan(task.id, dagPlan(), 'planner', undefined, warnings);
    const [proposed] = stored(task.id).filter((e) => e.type === 'plan.proposed');
    expect(proposed?.payload).toEqual({ planId: plan.id, version: 1, authorAgent: 'planner', warnings });
  });

  it('throws VersionConflict for a stale baseVersion and changes nothing', async () => {
    const task = await service.createTask(input());
    await service.savePlan(task.id, dagPlan(), 'planner');
    await service.savePlan(task.id, dagPlan(), 'planner', 1);

    const err = await rejection(service.savePlan(task.id, dagPlan(), 'user', 1));
    expect(err.code).toBe(ErrorCodes.VersionConflict);
    expect(err.data).toEqual({ currentVersion: 2 });
    expect((await rejection(service.savePlan(task.id, dagPlan(), 'user', 0))).code).toBe(
      ErrorCodes.VersionConflict,
    );
    expect(service.getTask(task.id).plans.map((p) => [p.version, p.status])).toEqual([
      [1, 'superseded'],
      [2, 'proposed'],
    ]);
  });

  it('accepts baseVersion 0 for the first plan and rejects concurrent writers with the same base', async () => {
    const task = await service.createTask(input());
    await service.savePlan(task.id, dagPlan(), 'planner', 0);
    const outcomes = await Promise.allSettled([
      service.savePlan(task.id, dagPlan(), 'a', 1),
      service.savePlan(task.id, dagPlan(), 'b', 1),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected']);
    expect(service.getTask(task.id).plans.map((p) => p.version)).toEqual([1, 2]);
  });

  it('refuses unknown and finished tasks', async () => {
    expect((await rejection(service.savePlan('nope', dagPlan(), 'a'))).code).toBe(ErrorCodes.NotFound);
    const task = await service.createTask(input());
    await service.transitionTask(task.id, 'cancelled');
    expect((await rejection(service.savePlan(task.id, dagPlan(), 'a'))).code).toBe(ErrorCodes.InvalidState);
  });
});

describe('approvePlan', () => {
  it('auto-approved plan stores no client (P3.3)', async () => {
    const task = await taskAwaitingApproval();
    emitted.length = 0;
    await service.approvePlan(task.id, 1);

    const plan = service.getTask(task.id).plans[0];
    expect(plan?.approvedByKind ?? null).toBeNull();
    expect(plan?.approvedByName ?? null).toBeNull();
    const approved = emitted.find((e) => e.type === 'plan.approved');
    expect(approved?.payload).not.toHaveProperty('clientKind');
    expect(approved?.payload).not.toHaveProperty('clientName');
  });

  it('stores the approving client on the plan and in the plan.approved payload (P3.3)', async () => {
    const task = await taskAwaitingApproval();
    emitted.length = 0;
    await service.approvePlan(task.id, 1, { clientKind: 'ide', clientName: 'IntelliJ IDEA' });

    const plan = service.getTask(task.id).plans[0];
    expect(plan?.approvedByKind).toBe('ide');
    expect(plan?.approvedByName).toBe('IntelliJ IDEA');
    const approved = emitted.find((e) => e.type === 'plan.approved');
    expect(approved?.payload).toMatchObject({ clientKind: 'ide', clientName: 'IntelliJ IDEA' });
  });

  it('approves a plan whose paths mean the whole repository instead of throwing', async () => {
    const task = await taskAwaitingApproval({
      summary: 'plan',
      subtasks: [subtaskSpec('S1', [], { paths: [''] }), subtaskSpec('S2', [], { paths: ['./'] })],
    });
    await service.approvePlan(task.id, 1);
    expect(service.getTask(task.id).task.state).toBe('running');
  });

  it('materialises the DAG, readies the roots and starts the task', async () => {
    const task = await taskAwaitingApproval();
    emitted.length = 0;
    await service.approvePlan(task.id, 1);

    const detail = service.getTask(task.id);
    expect(detail.task.state).toBe('running');
    expect(detail.plans.map((p) => p.status)).toEqual(['approved']);
    const byKey = new Map(detail.subtasks.map((s) => [s.key, s]));
    expect([...byKey.keys()].sort()).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect([...byKey.values()].map((s) => [s.key, s.state]).sort()).toEqual([
      ['S1', 'ready'],
      ['S2', 'ready'],
      ['S3', 'pending'],
      ['S4', 'pending'],
    ]);
    expect(byKey.get('S3')?.dependsOn.sort()).toEqual([byKey.get('S1')!.id, byKey.get('S2')!.id].sort());
    expect(byKey.get('S4')?.dependsOn).toEqual([byKey.get('S3')!.id]);
    expect(byKey.get('S1')?.dependsOn).toEqual([]);
    expect(byKey.get('S2')).toMatchObject({
      taskId: task.id,
      planId: detail.plans[0]!.id,
      title: 'Subtask S2',
      spec: { description: 'Do S2', paths: ['src/S2'], acceptance: ['it works'] },
      assignedAgent: 'claude',
      branch: `orchestra/${task.id}-S2`,
      reviewRound: 0,
    });
    expect(byKey.get('S1')?.assignedAgent).toBeUndefined();
    expect(byKey.get('S1')?.worktreePath).toBeUndefined();

    expect(emitted.map((e) => e.type)).toEqual([
      'plan.approved',
      'subtask.state_changed',
      'subtask.state_changed',
      'task.state_changed',
    ]);
    expect(emitted.at(-1)?.payload).toMatchObject({ from: 'awaiting_plan_approval', to: 'running' });
    expect(emitted).toEqual(stored(task.id).slice(-4));
  });

  it('approves the version asked for, not just the latest', async () => {
    const task = await service.createTask(input());
    await service.transitionTask(task.id, 'planning');
    await service.savePlan(task.id, dagPlan(), 'planner');
    const single: PlanV1 = { summary: 'one', subtasks: [subtaskSpec('S1')] };
    await service.savePlan(task.id, single, 'user', 1);
    await service.transitionTask(task.id, 'awaiting_plan_approval');

    expect((await rejection(service.approvePlan(task.id, 1))).code).toBe(ErrorCodes.VersionConflict);
    expect((await rejection(service.approvePlan(task.id, 7))).code).toBe(ErrorCodes.NotFound);
    await service.approvePlan(task.id, 2);
    expect(service.getTask(task.id).subtasks.map((s) => s.key)).toEqual(['S1']);
  });

  it('requires the task to be awaiting approval and the plan not yet approved', async () => {
    const draft = await service.createTask(input());
    await service.savePlan(draft.id, dagPlan(), 'planner');
    expect((await rejection(service.approvePlan(draft.id, 1))).code).toBe(ErrorCodes.InvalidState);
    expect((await rejection(service.approvePlan('nope', 1))).code).toBe(ErrorCodes.NotFound);

    const task = await taskAwaitingApproval();
    await service.approvePlan(task.id, 1);
    expect((await rejection(service.approvePlan(task.id, 1))).code).toBe(ErrorCodes.InvalidState);
  });

  it.each([
    ['a dependency on an unknown key', [subtaskSpec('S1', ['S9'])]],
    ['a self dependency', [subtaskSpec('S1', ['S1'])]],
    ['a cycle', [subtaskSpec('S1', ['S2']), subtaskSpec('S2', ['S1'])]],
    ['a duplicate key', [subtaskSpec('S1'), subtaskSpec('S1')]],
    ['a key outside the schema', [subtaskSpec('first')]],
    ['no subtasks', []],
  ])('rejects a plan with %s as PlanInvalid and changes nothing', async (_name, subtasks) => {
    const task = await taskAwaitingApproval({ summary: 'bad', subtasks });
    const before = stored(task.id).length;
    const err = await rejection(service.approvePlan(task.id, 1));
    expect(err.code).toBe(ErrorCodes.PlanInvalid);
    expect((err.data as { errors: string[] }).errors.length).toBeGreaterThan(0);
    const detail = service.getTask(task.id);
    expect(detail.task.state).toBe('awaiting_plan_approval');
    expect(detail.plans[0]?.status).toBe('proposed');
    expect(detail.subtasks).toEqual([]);
    expect(stored(task.id)).toHaveLength(before);
  });

  it('rolls everything back when an event cannot be appended', async () => {
    const task = await taskAwaitingApproval();
    failAppends = true;
    await expect(service.approvePlan(task.id, 1)).rejects.toThrow('append failed');
    failAppends = false;
    const detail = service.getTask(task.id);
    expect(detail.task.state).toBe('awaiting_plan_approval');
    expect(detail.plans[0]?.status).toBe('proposed');
    expect(detail.subtasks).toEqual([]);
    await service.approvePlan(task.id, 1);
    expect(service.getTask(task.id).subtasks).toHaveLength(4);
  });
});

describe('markDependentsReady', () => {
  async function finish(id: string, via: 'merged' | 'skipped') {
    if (via === 'skipped') return service.transitionSubtask(id, 'skipped', 'user skip');
    for (const to of ['in_progress', 'in_review', 'approved', 'merged'] as const) {
      await service.transitionSubtask(id, to);
    }
  }

  it('readies a pending subtask only once every dependency is merged or skipped', async () => {
    const { task, subtask } = await approvedTask();
    const state = (key: string) => store.subtasks.get(subtask(key))?.state;

    expect(await service.markDependentsReady(task.id)).toEqual([]);

    await finish(subtask('S1'), 'merged');
    expect(await service.markDependentsReady(task.id)).toEqual([]);
    expect(state('S3')).toBe('pending');

    await finish(subtask('S2'), 'skipped');
    emitted.length = 0;
    const readied = await service.markDependentsReady(task.id);
    expect(readied.map((s) => [s.key, s.state])).toEqual([['S3', 'ready']]);
    expect(state('S3')).toBe('ready');
    expect(state('S4')).toBe('pending');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'subtask.state_changed',
      payload: { key: 'S3', from: 'pending', to: 'ready' },
    });

    expect(await service.markDependentsReady(task.id)).toEqual([]);
    await finish(subtask('S3'), 'merged');
    expect((await service.markDependentsReady(task.id)).map((s) => s.key)).toEqual(['S4']);
  });

  it('does not ready a subtask whose dependency failed or was cancelled', async () => {
    const { task, subtask } = await approvedTask();
    await finish(subtask('S1'), 'merged');
    await service.transitionSubtask(subtask('S2'), 'failed');
    expect(await service.markDependentsReady(task.id)).toEqual([]);
    expect(store.subtasks.get(subtask('S3'))?.state).toBe('pending');
  });
});

describe('read models', () => {
  it('getTask returns the full aggregate and answers NotFound otherwise', async () => {
    const { task, subtask } = await approvedTask();
    const runId = newId();
    store.runs.insert({
      id: runId,
      taskId: task.id,
      subtaskId: subtask('S1'),
      kind: 'implement',
      agentId: 'a',
      pid: 99,
      state: 'running',
    });
    store.reviews.insert({
      id: newId(),
      subtaskId: subtask('S1'),
      runId,
      round: 1,
      verdict: 'approve',
      body: { verdict: 'approve', summary: 'ok', issues: [], acceptanceCheck: [] },
    });

    const detail = service.getTask(task.id);
    expect(detail.task.id).toBe(task.id);
    expect(detail.plans).toHaveLength(1);
    expect(detail.subtasks).toHaveLength(4);
    expect(detail.runs.map((r) => r.id)).toEqual([runId]);
    expect(detail.runs[0]).not.toHaveProperty('pid');
    expect(detail.reviews).toHaveLength(1);
    expect(() => service.getTask('nope')).toThrow(OrchestraError);
  });

  it('getTask leaves progress off by default and adds it on request', async () => {
    const { task, subtask } = await approvedTask();
    const runId = newId();
    store.runs.insert({ id: runId, taskId: task.id, subtaskId: subtask('S1'), kind: 'implement', agentId: 'a', state: 'running' });

    expect(service.getTask(task.id).task).not.toHaveProperty('progress');
    const withProgress = service.getTask(task.id, { progress: true }).task.progress;
    expect(withProgress?.subtasks).toHaveLength(4);
    expect(withProgress?.subtasks.find((s) => s.key === 'S1')?.run).toMatchObject({ runId, kind: 'implement' });
    expect(service.listTasks().items[0]?.progress?.step).toBeDefined();
  });

  it('listTasks pages newest first with a cursor and filters by state', async () => {
    const created = [];
    for (let i = 0; i < 5; i++) created.push(await service.createTask(input({ title: `t${i}` })));
    await service.transitionTask(created[1]!.id, 'planning');
    await service.transitionTask(created[3]!.id, 'planning');

    const first = service.listTasks({ limit: 2 });
    expect(first.items.map((t) => t.title)).toEqual(['t4', 't3']);
    const second = service.listTasks({ limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((t) => t.title)).toEqual(['t2', 't1']);
    const third = service.listTasks({ limit: 2, cursor: second.nextCursor! });
    expect(third).toEqual({ items: [expect.objectContaining({ title: 't0' })], nextCursor: null });

    expect(service.listTasks({ state: 'planning' })).toMatchObject({ nextCursor: null });
    expect(service.listTasks({ state: 'planning' }).items.map((t) => t.title)).toEqual(['t3', 't1']);
    expect(service.listTasks({ limit: 5 }).nextCursor).toBeNull();
    expect(service.listTasks().items).toHaveLength(5);
  });
});

describe('applyReview', () => {
  const body = (verdict: ReviewV1['verdict'] = 'approve'): ReviewV1 => ({
    verdict,
    summary: 'summary',
    issues: [{ severity: 'major', message: 'm' }],
    acceptanceCheck: [],
  });

  async function inReview() {
    const { task, subtask } = await approvedTask();
    const id = subtask('S1');
    await service.transitionSubtask(id, 'in_progress');
    await service.transitionSubtask(id, 'in_review');
    store.runs.insert({
      id: 'R1',
      taskId: task.id,
      subtaskId: id,
      kind: 'review',
      agentId: 'rev',
      state: 'succeeded',
    });
    return { task, id };
  }

  const apply = (
    id: string,
    to: 'approved' | 'changes_requested' | 'blocked',
    verdict: ReviewV1['verdict'],
  ) =>
    service.applyReview({
      subtaskId: id,
      runId: 'R1',
      verdict,
      body: body('approve'),
      reviewerAgent: 'rev',
      decide: () => ({ to, reason: `because ${to}` }),
    });

  it('stores the review, moves the subtask and records both events together', async () => {
    const { task, id } = await inReview();
    const before = stored(task.id).length;
    const { review, subtask } = await apply(id, 'approved', 'approve');

    expect(subtask).toMatchObject({ state: 'approved', reviewRound: 0 });
    expect(store.reviews.listByTask(task.id)).toEqual([review]);
    expect(review).toMatchObject({ subtaskId: id, runId: 'R1', round: 0, verdict: 'approve' });
    expect(
      stored(task.id)
        .slice(before)
        .map((e) => e.type),
    ).toEqual(['review.completed', 'subtask.state_changed']);
    expect(stored(task.id).at(-2)?.payload).not.toHaveProperty('originalVerdict');
    expect(stored(task.id).at(-1)?.payload).toMatchObject({
      from: 'in_review',
      to: 'approved',
      reason: 'because approved',
      reviewId: review.id,
      round: 0,
    });
  });

  it('starts the next round with changes_requested only, and names an overridden verdict', async () => {
    const { task, id } = await inReview();
    const { subtask } = await apply(id, 'changes_requested', 'request_changes');
    expect(subtask).toMatchObject({ state: 'changes_requested', reviewRound: 1 });
    expect(store.subtasks.get(id)?.reviewRound).toBe(1);
    expect(stored(task.id).at(-2)?.payload).toMatchObject({
      verdict: 'request_changes',
      originalVerdict: 'approve',
      round: 0,
    });
  });

  it('does not bump the round for a block', async () => {
    const { id } = await inReview();
    expect((await apply(id, 'blocked', 'reject')).subtask).toMatchObject({
      state: 'blocked',
      reviewRound: 0,
    });
  });

  it.each([
    ['review.completed', 'review.completed'],
    ['subtask.state_changed', 'subtask.state_changed'],
  ])('writes nothing when appending %s fails', async (_name, type) => {
    const { task, id } = await inReview();
    const before = stored(task.id).length;
    failAppendType = type;
    await expect(apply(id, 'changes_requested', 'request_changes')).rejects.toThrow('append failed');
    failAppendType = undefined;

    expect(store.reviews.listByTask(task.id)).toEqual([]);
    expect(store.subtasks.get(id)).toMatchObject({ state: 'in_review', reviewRound: 0 });
    expect(stored(task.id)).toHaveLength(before);
    // Nothing was half done: the same review can be applied afterwards.
    await expect(apply(id, 'changes_requested', 'request_changes')).resolves.toBeDefined();
  });

  it('refuses a subtask that is no longer in_review and writes nothing', async () => {
    const { task, id } = await inReview();
    await service.transitionSubtask(id, 'cancelled', 'user');
    const before = stored(task.id).length;

    expect((await rejection(apply(id, 'approved', 'approve'))).code).toBe(ErrorCodes.InvalidState);
    expect(store.reviews.listByTask(task.id)).toEqual([]);
    expect(store.subtasks.get(id)).toMatchObject({ state: 'cancelled', reviewRound: 0 });
    expect(stored(task.id)).toHaveLength(before);
  });

  it('refuses a subtask whose task has ended and an unknown subtask', async () => {
    const { task, id } = await inReview();
    await service.transitionTask(task.id, 'cancelled', 'user');
    expect((await rejection(apply(id, 'approved', 'approve'))).code).toBe(ErrorCodes.InvalidState);
    expect(store.reviews.listByTask(task.id)).toEqual([]);
    expect((await rejection(apply('nope', 'approved', 'approve'))).code).toBe(ErrorCodes.NotFound);
  });
});
