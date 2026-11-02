import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TaskDetail, TaskRecord } from '@orchestra/protocol';
import { ActivityFeedScreen } from '../src/screens/ActivityFeedScreen.tsx';
import { AgentsScreen } from '../src/screens/AgentsScreen.tsx';
import { checkFileScopeOverlap, PlanApprovalScreen } from '../src/screens/PlanApprovalScreen.tsx';
import { PermissionScreen } from '../src/screens/PermissionScreen.tsx';
import { ResultReviewScreen } from '../src/screens/ResultReviewScreen.tsx';
import { TaskBoardScreen } from '../src/screens/TaskBoardScreen.tsx';
import { TaskCreateScreen } from '../src/screens/TaskCreateScreen.tsx';
import { translations } from '../src/store/i18n.ts';

describe('Web UI 7 Canonical Screens', () => {
  const t = translations.en;

  const sampleTask: TaskRecord = {
    id: 't-123',
    title: 'Implement Search Feature',
    description: 'Add full text search',
    state: 'running',
    mode: 'step',
    baseCommit: 'commit-0',
    integrationBranch: 'orchestra/t-123',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const sampleDetail: TaskDetail = {
    task: sampleTask,
    plans: [
      {
        id: 'plan-1',
        taskId: 't-123',
        version: 1,
        authorAgent: 'mock-claude',
        status: 'proposed',
        createdAt: 1000,
        body: {
          summary: 'Search plan',
          subtasks: [
            {
              key: 'S1',
              title: 'Search Index API',
              description: 'Index documents',
              paths: ['src/api/**', 'src/search.ts'],
              acceptance: ['API passes tests'],
              dependsOn: [],
            },
            {
              key: 'S2',
              title: 'Search UI Filter',
              description: 'Filter UI',
              paths: ['src/ui/**', 'src/search.ts'],
              acceptance: ['UI renders'],
              dependsOn: ['S1'],
            },
          ],
        },
      },
    ],
    subtasks: [
      {
        id: 's-1',
        taskId: 't-123',
        planId: 'plan-1',
        key: 'S1',
        title: 'Search Index API',
        state: 'in_progress',
        assignedAgent: 'mock-claude',
        spec: { description: 'Index documents', paths: ['src/api/**'], acceptance: ['API passes tests'] },
        dependsOn: [],
        reviewRound: 0,
      },
    ],
    runs: [
      {
        id: 'r-1',
        taskId: 't-123',
        subtaskId: 's-1',
        kind: 'implement',
        agentId: 'mock-claude',
        state: 'running',
        costUsd: 0.12,
      },
    ],
    reviews: [],
  };

  it('1. TaskBoardScreen renders task list, status badge, and new task button', () => {
    const html = renderToString(
      <TaskBoardScreen
        tasks={[sampleTask]}
        activeTaskId="t-123"
        onSelectTask={() => {}}
        onNewTask={() => {}}
        t={t}
      />,
    );
    expect(html).toContain('Implement Search Feature');
    expect(html).toContain('running');
    expect(html).toContain('Create Task');
  });

  it('2. TaskCreateScreen renders form fields and submit button', () => {
    const html = renderToString(
      <TaskCreateScreen
        onSubmit={() => Promise.resolve()}
        onCancel={() => {}}
        agents={[]}
        t={t}
      />,
    );
    expect(html).toContain('Title');
    expect(html).toContain('Description');
    expect(html).toContain('Execution Mode');
    expect(html).toContain('Start Task');
  });

  it('3. PlanApprovalScreen detects file scope overlaps and renders warnings', () => {
    const overlaps = checkFileScopeOverlap(sampleDetail.plans[0]!.body.subtasks);
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]?.subtasks).toEqual(['S1', 'S2']);
    expect(overlaps[0]?.file).toBe('src/search.ts');

    // Tests glob pattern overlap
    const globOverlaps = checkFileScopeOverlap([
      { key: 'S1', title: 'T1', description: 'd', paths: ['src/api/**'], acceptance: ['a'], dependsOn: [] },
      { key: 'S2', title: 'T2', description: 'd', paths: ['src/api/auth.ts'], acceptance: ['a'], dependsOn: [] },
    ]);
    expect(globOverlaps).toHaveLength(1);
    expect(globOverlaps[0]?.subtasks).toEqual(['S1', 'S2']);

    const html = renderToString(
      <PlanApprovalScreen
        task={sampleTask}
        plan={sampleDetail.plans[0]!.body}
        version={1}
        onApprove={() => Promise.resolve()}
        onEdit={() => {}}
        t={t}
      />,
    );
    expect(html).toContain('Warning: Overlapping file scope detected');
    expect(html).toContain('src/search.ts');
    expect(html).toContain('Approve &amp; Start Execution');
  });

  it('4. ActivityFeedScreen renders active runs with agent and kind', () => {
    const html = renderToString(
      <ActivityFeedScreen
        runs={sampleDetail.runs}
        t={t}
      />,
    );
    expect(html).toContain('mock-claude');
    expect(html).toContain('implement');
    expect(html).toContain('$0.12');
  });

  it('5. PermissionScreen renders tool, command, and choices', () => {
    const html = renderToString(
      <PermissionScreen
        request={{
          requestId: 'req-1',
          tool: 'terminal',
          command: 'npm install lodash',
          options: [
            { optionId: 'opt-allow', name: 'Allow once', kind: 'allow', duration: 'once' },
            { optionId: 'opt-deny', name: 'Deny', kind: 'deny', duration: 'once' },
          ],
        }}
        onRespond={() => Promise.resolve()}
        t={t}
      />,
    );
    expect(html).toContain('Agent Permission Request');
    expect(html).toContain('npm install lodash');
    expect(html).toContain('Allow once');
    expect(html).toContain('Deny');
  });

  it('6. ResultReviewScreen displays changed files and defaults to keep_branch', () => {
    const html = renderToString(
      <ResultReviewScreen
        detail={sampleDetail}
        diffs={[{ path: 'src/search.ts', status: 'modified', leftRef: 'a', rightRef: 'b' }]}
        onDecide={() => Promise.resolve()}
        onOpenDiff={() => {}}
        onOpenFile={() => {}}
        t={t}
      />,
    );
    expect(html).toContain('src/search.ts');
    expect(html).toContain('Keep Branch (Default)');
    expect(html).toContain('Request Changes');
    expect(html).toContain('Reject Task');
  });

  it('7. AgentsScreen renders configured agents and health badges', () => {
    const html = renderToString(
      <AgentsScreen
        agents={[
          {
            id: 'mock-claude',
            transport: 'acp',
            roles: ['planner', 'implementer'],
            health: { ready: true, installed: true, authenticated: true },
          },
        ]}
        onRefresh={() => Promise.resolve()}
        t={t}
      />,
    );
    expect(html).toContain('mock-claude');
    expect(html).toContain('Ready');
    expect(html).toContain('planner, implementer');
  });
});
