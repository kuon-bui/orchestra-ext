import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConfigV1, PlanRecord } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store, type SubtaskRow, type TaskRow } from '../store/index.ts';
import { newId } from '../util/ids.ts';
import { agentWanted } from './wanted.ts';

let tmp: string;
let savedHome: string | undefined;
let store: Store;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'orchestra-wanted-'));
  savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });
  store = openStore(repo);
});

afterEach(() => {
  store.close();
  if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
  else process.env.ORCHESTRA_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const config = (roles: ConfigV1['roles'] = {}): ConfigV1 => ({ version: 1, roles });

function addTask(over: Partial<TaskRow> = {}): TaskRow {
  const row: TaskRow = {
    id: newId(),
    title: 't',
    description: 'd',
    state: 'running',
    mode: 'auto',
    baseCommit: 'abc123',
    integrationBranch: 'orchestra/x',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
  store.tasks.insert(row);
  return row;
}

function addPlan(taskId: string, preferredAgent?: string, status: PlanRecord['status'] = 'proposed'): PlanRecord {
  const plan: PlanRecord = {
    id: newId(),
    taskId,
    version: 1,
    authorAgent: 'claude',
    body: {
      summary: 's',
      subtasks: [
        {
          key: 'S1',
          title: 'S1',
          description: 'do',
          paths: ['a'],
          acceptance: ['ok'],
          dependsOn: [],
          ...(preferredAgent ? { preferredAgent } : {}),
        },
      ],
    },
    status,
    createdAt: 1,
  };
  store.plans.insert(plan);
  return plan;
}

function addSubtask(taskId: string, planId: string, assignedAgent?: string): void {
  const row: SubtaskRow = {
    id: newId(),
    taskId,
    planId,
    key: 'S1',
    title: 'S1',
    spec: { description: 'do', paths: ['a'], acceptance: ['ok'] },
    state: 'in_progress',
    reviewRound: 0,
    ...(assignedAgent ? { assignedAgent } : {}),
  };
  store.subtasks.insert(row);
}

describe('agentWanted', () => {
  it('is true for an agent in roles', () => {
    expect(agentWanted('agy', config({ implementers: ['codex', 'agy'] }), store)).toBe(true);
    expect(agentWanted('agy', config({ reviewers: ['agy'] }), store)).toBe(true);
    expect(agentWanted('agy', config({ planner: 'agy' }), store)).toBe(true);
  });

  it('is true for an agent assigned in a running task', () => {
    const t = addTask({ state: 'running' });
    addSubtask(t.id, addPlan(t.id, undefined, 'approved').id, 'agy');
    expect(agentWanted('agy', config(), store)).toBe(true);
  });

  it('is true for the planner or a model pin agent of a task in flight', () => {
    addTask({ state: 'planning', plannerAgent: 'agy' });
    expect(agentWanted('agy', config(), store)).toBe(true);
    expect(agentWanted('other', config(), store)).toBe(false);
    addTask({ state: 'integrating', models: { review: { agent: 'other', model: 'm' } } });
    expect(agentWanted('other', config(), store)).toBe(true);
  });

  it('is true for the preferred agent of a plan awaiting approval', () => {
    const t = addTask({ state: 'awaiting_plan_approval' });
    addPlan(t.id, 'agy');
    expect(agentWanted('agy', config(), store)).toBe(true);
  });

  it('is false otherwise', () => {
    expect(agentWanted('agy', config({ planner: 'claude', implementers: ['codex'] }), store)).toBe(false);
    const done = addTask({ state: 'completed', plannerAgent: 'agy' });
    addSubtask(done.id, addPlan(done.id, 'agy').id, 'agy');
    const paused = addTask({ state: 'paused', models: { implement: { agent: 'agy', model: 'm' } } });
    addSubtask(paused.id, addPlan(paused.id, 'agy').id, 'agy');
    expect(agentWanted('agy', config(), store)).toBe(false);
  });
});
