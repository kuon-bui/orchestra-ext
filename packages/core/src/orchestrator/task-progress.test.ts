import type { AgentEvent, RunKind, TaskState } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import { newId } from '../util/ids.ts';
import { computeProgress } from './task-progress.ts';

let fx: StoreFixture;
let planId: string;
let subtaskId: string;
let ts: number;

beforeEach(() => {
  fx = createStoreFixture();
  planId = newId();
  subtaskId = newId();
  ts = 1000;
  fx.store.plans.insert({
    id: planId,
    taskId: fx.taskId,
    version: 1,
    authorAgent: 'mock',
    body: { summary: 'p', subtasks: [] },
    status: 'approved',
    createdAt: 1,
  });
  fx.store.subtasks.insert({
    id: subtaskId,
    taskId: fx.taskId,
    planId,
    key: 'S1',
    title: 'Sub 1',
    spec: { description: 'd', paths: [], acceptance: [] },
    state: 'in_progress',
    reviewRound: 0,
  });
});

afterEach(() => fx.cleanup());

function addRun(kind: RunKind, withSubtask: boolean): string {
  const id = newId();
  fx.store.runs.insert({
    id,
    taskId: fx.taskId,
    ...(withSubtask ? { subtaskId } : {}),
    kind,
    agentId: 'mock',
    state: 'running',
    startedAt: ts,
  });
  return id;
}

function output(runId: string, payload: AgentEvent): void {
  fx.store.events.append({ taskId: fx.taskId, runId, type: 'run.output', ts: ts++, payload });
}

function progress() {
  const task = fx.store.tasks.get(fx.taskId)!;
  return computeProgress(fx.store, task, fx.store.subtasks.listByTask(fx.taskId), fx.store.runs.listByTask(fx.taskId));
}

const answer = (text: string): AgentEvent => ({ kind: 'message', channel: 'answer', text });
const thought = (text: string): AgentEvent => ({ kind: 'message', channel: 'thought', text });
const tool = (title: string, paths?: string[]): AgentEvent => ({
  kind: 'tool_call',
  id: newId(),
  title,
  status: 'running',
  ...(paths ? { paths } : {}),
});

describe('computeProgress', () => {
  it('reports the step of the task state and one entry per subtask', () => {
    fx.store.tasks.update(fx.taskId, { state: 'running' });
    expect(progress()).toEqual({
      step: 'implement',
      subtasks: [{ subtaskId, key: 'S1', state: 'in_progress' }],
    });
  });

  it('maps the step of a paused task from its pausedFrom', () => {
    fx.store.tasks.update(fx.taskId, { state: 'paused', pausedFrom: 'integrating' as TaskState });
    expect(progress().step).toBe('integrate');
  });

  it('maps the step of a failed task from its failedFrom', () => {
    fx.store.tasks.update(fx.taskId, { state: 'failed', failedFrom: 'awaiting_plan_approval' as TaskState });
    expect(progress().step).toBe('approve');
  });

  it('maps the step of a cancelled task from its last state change', () => {
    fx.store.events.append({
      taskId: fx.taskId,
      type: 'task.state_changed',
      ts: 1,
      payload: { from: 'running', to: 'cancelled' },
    });
    fx.store.tasks.update(fx.taskId, { state: 'cancelled' });
    expect(progress().step).toBe('implement');
  });

  it('maps a cancelled task without a recorded state change to plan', () => {
    fx.store.tasks.update(fx.taskId, { state: 'cancelled' });
    expect(progress().step).toBe('plan');
  });

  it('last is the newest tool_call or answer', () => {
    const run = addRun('implement', true);
    output(run, tool('Read', ['old.ts']));
    output(run, answer('first answer\nsecond line'));
    output(run, tool('Edit', ['src/a.ts', 'src/b.ts']));
    expect(progress().subtasks[0]).toMatchObject({
      run: { runId: run, kind: 'implement', agentId: 'mock', state: 'running' },
      last: { kind: 'tool_call', text: 'Edit src/a.ts', ts: 1002 },
    });
    output(run, answer('\nAll done\nbye'));
    expect(progress().subtasks[0]?.last).toEqual({ kind: 'message', text: 'All done', ts: 1003 });
  });

  it('thoughts and usage are skipped', () => {
    const run = addRun('implement', true);
    output(run, answer('real'));
    output(run, thought('thinking'));
    output(run, { kind: 'usage', inputTokens: 5 });
    output(run, { kind: 'plan', entries: [{ content: 'x', status: 'pending' }] });
    expect(progress().subtasks[0]?.last).toEqual({ kind: 'message', text: 'real', ts: 1000 });
  });

  it('has no last when the newest 50 outputs hold no activity', () => {
    const run = addRun('implement', true);
    output(run, answer('too old'));
    for (let i = 0; i < 50; i++) output(run, thought(`t${i}`));
    expect(progress().subtasks[0]?.last).toBeUndefined();
  });

  it('skips run.output rows whose payload is null or not an object', () => {
    const run = addRun('implement', true);
    output(run, answer('still found'));
    fx.store.events.append({ taskId: fx.taskId, runId: run, type: 'run.output', ts: ts++, payload: null });
    fx.store.events.append({ taskId: fx.taskId, runId: run, type: 'run.output', ts: ts++, payload: 'text' });
    fx.store.events.append({ taskId: fx.taskId, runId: run, type: 'run.output', ts: ts++, payload: 7 });
    expect(progress().subtasks[0]?.last).toEqual({ kind: 'message', text: 'still found', ts: 1000 });
  });

  it('long text is cut at 160 characters', () => {
    const run = addRun('implement', true);
    output(run, answer('z'.repeat(400)));
    const text = progress().subtasks[0]?.last?.text ?? '';
    expect(Array.from(text)).toHaveLength(160);
    expect(text.endsWith('…')).toBe(true);
  });

  it('takes the latest run of a subtask, whatever its kind', () => {
    const impl = addRun('implement', true);
    output(impl, answer('from implement'));
    const review = addRun('review', true);
    output(review, answer('from review'));
    const entry = progress().subtasks[0];
    expect(entry?.run).toMatchObject({ runId: review, kind: 'review' });
    expect(entry?.last?.text).toBe('from review');
  });

  it('puts the review round of the subtask on its run', () => {
    fx.store.subtasks.update(subtaskId, { reviewRound: 2 });
    addRun('fix', true);
    expect(progress().subtasks[0]?.run?.round).toBe(2);
  });

  it('taskRun is the latest plan or integrate_fix run', () => {
    const plan = addRun('plan', false);
    output(plan, answer('planning'));
    const sub = addRun('implement', true);
    output(sub, answer('sub work'));
    expect(progress().taskRun).toMatchObject({ runId: plan, kind: 'plan' });
    expect(progress().taskLast?.text).toBe('planning');
    const fix = addRun('integrate_fix', false);
    output(fix, tool('Run tests'));
    const got = progress();
    expect(got.taskRun).toMatchObject({ runId: fix, kind: 'integrate_fix' });
    expect(got.taskLast).toEqual({ kind: 'tool_call', text: 'Run tests', ts: 1002 });
  });

  it('leaves taskRun out when there is no plan or integrate_fix run', () => {
    addRun('implement', true);
    const got = progress();
    expect(got.taskRun).toBeUndefined();
    expect(got.taskLast).toBeUndefined();
  });
});
