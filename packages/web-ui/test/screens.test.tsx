import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TaskDetail, TaskRecord } from '@orchestra/protocol';
import { detailTask, TaskDetailScreen } from '../src/screens/TaskDetailScreen.tsx';
import { ActivityLine, ActivityLog, RunBlockView } from '../src/components/ActivityLog.tsx';
import { stableHandler } from '../src/components/stable-handler.ts';
import { AgentsScreen } from '../src/screens/AgentsScreen.tsx';
import { checkFileScopeOverlap, PlanApprovalScreen } from '../src/screens/PlanApprovalScreen.tsx';
import { PermissionScreen } from '../src/screens/PermissionScreen.tsx';
import { ResultReviewScreen } from '../src/screens/ResultReviewScreen.tsx';
import { TaskBoardScreen } from '../src/screens/TaskBoardScreen.tsx';
import { TaskCreateScreen } from '../src/screens/TaskCreateScreen.tsx';
import {
  budgetPrefill,
  canResume,
  effectiveCurrent,
  pausedReasonText,
  resumeBudget,
  TaskControlsView,
} from '../src/components/TaskControls.tsx';
import { TESTIDS } from '../src/testids.ts';
import { translations } from '../src/store/i18n.ts';
import { App, ConnectionBanner, noticeText, tryContinue } from '../src/App.tsx';
import {
  ContinueDialogView,
  continueOptions,
  defaultPlanner,
  firstContinueStep,
  keptPlanModel,
  needsPlanner,
  openContinueDialog,
} from '../src/components/ContinueDialog.tsx';
import type { ContinueStep } from '../src/components/ContinueDialog.tsx';
import {
  AgentModelPicker,
  hasPinnableModels,
  healthKindOf,
  pickAgent,
  pickModel,
  pinOf,
  selectableAgents,
} from '../src/components/AgentModelPicker.tsx';
import type { PickerValue } from '../src/components/AgentModelPicker.tsx';
import { pickedPins } from '../src/screens/TaskCreateScreen.tsx';
import { createMockBridge } from '../src/bridge/host-bridge.ts';
import { WebUiRpcClient } from '../src/bridge/rpc-client.ts';
import { createOrchestraStore } from '../src/store/orchestra-store.ts';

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

  describe('board card progress (P4.10)', () => {
    const STEPS = ['plan', 'approve', 'implement', 'integrate', 'result'];
    const withProgress = (over: Partial<TaskRecord>): TaskRecord => ({
      ...sampleTask,
      progress: { step: 'implement', subtasks: [] },
      ...over,
    });
    const board = (task: TaskRecord, extra: Partial<React.ComponentProps<typeof TaskBoardScreen>> = {}) =>
      renderToString(
        <TaskBoardScreen
          tasks={[task]}
          activeTaskId={null}
          onSelectTask={() => {}}
          onNewTask={() => {}}
          onContinueTask={() => {}}
          t={t}
          {...extra}
        />,
      );
    /** The `data-status` of a step cell, whichever order the attributes are rendered in. */
    const statusOf = (html: string, step: string): string | undefined => {
      const tag = new RegExp(`<[^>]*data-testid="${TESTIDS.taskStep('t-123', step)}"[^>]*>`).exec(html)?.[0];
      return tag ? /data-status="([a-z]+)"/.exec(tag)?.[1] : undefined;
    };

    it('card shows the step bar with done/current cells', () => {
      const html = board(withProgress({}));
      expect(html).toContain(`data-testid="${TESTIDS.taskStepBar('t-123')}"`);
      expect(STEPS.map((s) => statusOf(html, s))).toEqual(['done', 'done', 'current', 'todo', 'todo']);
      expect(html.indexOf(t.stepPlan)).toBeLessThan(html.indexOf(t.stepResult));
    });

    it('step bar marks the failed cell, and no cell as current when cancelled', () => {
      const failed = board(withProgress({ state: 'failed', progress: { step: 'integrate', subtasks: [] } }));
      expect(STEPS.map((s) => statusOf(failed, s))).toEqual(['done', 'done', 'done', 'failed', 'todo']);
      const cancelled = board(withProgress({ state: 'cancelled' }));
      expect(cancelled).not.toContain('data-status="current"');
      expect(cancelled).not.toContain('data-status="failed"');
    });

    it('card shows the last activity of each subtask', () => {
      const html = board(
        withProgress({
          progress: {
            step: 'implement',
            subtasks: [
              {
                subtaskId: 's-1',
                key: 'S1',
                state: 'in_review',
                run: { runId: 'r-1', kind: 'review', agentId: '9router', state: 'running' },
              },
              {
                subtaskId: 's-2',
                key: 'S2',
                state: 'in_progress',
                run: { runId: 'r-2', kind: 'implement', agentId: 'claude', state: 'running' },
                last: { kind: 'tool_call', text: 'Edit src/allocate.ts', ts: 1 },
              },
            ],
          },
        }),
      );
      expect(html).toContain(`data-testid="${TESTIDS.subtaskLast('S1')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskLast('S2')}"`);
      expect(html).toContain('9router is reviewing');
      expect(html).toContain('Edit src/allocate.ts');
      expect(html).toContain('in_review');
      expect(html).toContain('in_progress');
    });

    it('card shows the task-level line while planning', () => {
      const html = board(
        withProgress({
          state: 'planning',
          progress: {
            step: 'plan',
            subtasks: [],
            taskRun: { runId: 'r-0', kind: 'plan', agentId: 'claude', state: 'running' },
            taskLast: { kind: 'tool_call', text: 'Read src/version.ts', ts: 1 },
          },
        }),
      );
      expect(html).toContain(`data-testid="${TESTIDS.taskLast('t-123')}"`);
      expect(html).toContain('claude is planning');
      expect(html).toContain('Read src/version.ts');
    });

    it('failed card shows the reason and Continue', () => {
      const html = board(withProgress({ state: 'failed', failedFrom: 'running', failedReason: 'main_repo_modified' }));
      expect(html).toContain(`data-testid="${TESTIDS.taskFailedReason('t-123')}"`);
      expect(html).toContain(t.failMainRepoModified);
      expect(html).not.toContain('>main_repo_modified<');
      expect(html).toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
    });

    it('failed card shows readable planning and orchestrator reasons, and any other reason as it is', () => {
      const failedWith = (failedReason: string) =>
        board(withProgress({ state: 'failed', failedFrom: 'planning', failedReason }));
      expect(failedWith('planning failed after 2 attempts: command_not_found')).toContain(
        t.failPlanning.replace('{detail}', 'command_not_found'),
      );
      expect(failedWith('orchestrator_error: merge exploded')).toContain(
        t.failOrchestrator.replace('{detail}', 'merge exploded'),
      );
      expect(failedWith('odd <reason>')).toContain('odd &lt;reason&gt;');
    });

    it('failed card from an older core (no failedFrom) has no Continue', () => {
      const html = board({ ...sampleTask, state: 'failed' });
      expect(html).not.toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
      const reasonOnly = board(withProgress({ state: 'failed', failedReason: 'x' }));
      expect(reasonOnly).not.toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
    });

    it('keeps a long last-activity text inside a narrow sidebar card', () => {
      const long = 'Edit packages/web-ui/src/screens/TaskBoardScreen.tsx'.repeat(3);
      const html = board(
        withProgress({
          state: 'failed',
          failedFrom: 'running',
          failedReason: 'x'.repeat(120),
          progress: {
            step: 'implement',
            subtasks: [{ subtaskId: 's-1', key: 'S1', state: 'in_progress', last: { kind: 'tool_call', text: long, ts: 1 } }],
          },
        }),
      );
      const classesOf = (testid: string): string[] => {
        const tag = new RegExp(`<[^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0] ?? '';
        return (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ');
      };
      // The grid track and the card may shrink below their content; the texts break anywhere.
      expect(/<div class="([^"]*)"><div[^>]*taskCard/.exec(html)?.[1]?.split(' ')).toEqual(
        expect.arrayContaining(['grid-cols-1']),
      );
      expect(classesOf(TESTIDS.taskCard('t-123'))).toContain('min-w-0');
      expect(classesOf(TESTIDS.subtaskRow('S1'))).toContain('min-w-0');
      expect(classesOf(TESTIDS.subtaskLast('S1'))).toContain('[overflow-wrap:anywhere]');
      expect(classesOf(TESTIDS.taskFailedReason('t-123'))).toContain('[overflow-wrap:anywhere]');
      const task = board(
        withProgress({
          state: 'planning',
          progress: { step: 'plan', subtasks: [], taskLast: { kind: 'tool_call', text: long, ts: 1 } },
        }),
      );
      const line = new RegExp(`<[^>]*data-testid="${TESTIDS.taskLast('t-123')}"[^>]*>`).exec(task)?.[0] ?? '';
      expect(line).toContain('[overflow-wrap:anywhere]');
    });

    it('card without progress renders state only', () => {
      const html = board(sampleTask);
      expect(html).toContain('running');
      expect(html).not.toContain(`data-testid="${TESTIDS.taskStepBar('t-123')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskLast('t-123')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
    });

    it('keeps the subtask action buttons on a card with progress, one row per subtask', () => {
      const failedSubtask = { ...sampleDetail.subtasks[0]!, id: 's-1', key: 'S1', state: 'failed' as const };
      const html = board(
        withProgress({ progress: { step: 'implement', subtasks: [{ subtaskId: 's-1', key: 'S1', state: 'failed' }] } }),
        { activeTaskId: 't-123', subtasks: [failedSubtask], onRetrySubtask: () => {} },
      );
      expect(html.match(new RegExp(`data-testid="${TESTIDS.subtaskRow('S1')}"`, 'g'))).toHaveLength(1);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskRetry('S1')}"`);
    });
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

  const briefScreen = (subtask: { paths: string[]; acceptance: string[] }) =>
    renderToString(
      <PlanApprovalScreen
        task={sampleTask}
        plan={{
          summary: 's',
          subtasks: [{ key: 'S1', title: 'T', description: 'Add a.ts.', dependsOn: [], ...subtask }],
        }}
        version={1}
        onApprove={() => Promise.resolve()}
        onEdit={() => {}}
        t={t}
      />,
    );

  it('PlanApprovalScreen shows vague brief warnings', () => {
    const html = briefScreen({ paths: [], acceptance: ['It works correctly'] });
    expect(html).toContain(`data-testid="${TESTIDS.planBriefWarnings}"`);
    expect(html).toContain('Warning: Some subtask briefs look vague');
    expect(html).toContain('It works correctly');
    expect(html).toContain('no paths declared');
  });

  it('PlanApprovalScreen shows no brief warnings for a concrete plan', () => {
    const html = briefScreen({ paths: ['a.ts'], acceptance: ['a.ts exports `greet`'] });
    expect(html).not.toContain(TESTIDS.planBriefWarnings);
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

  describe('data-testids and action buttons', () => {
    it('TaskBoardScreen renders newTaskButton, taskState, and subtask buttons for failed vs non-failed states', () => {
      const failedSubtask = {
        id: 's-failed',
        taskId: 't-123',
        planId: 'plan-1',
        key: 'S-FAIL',
        title: 'Failed subtask',
        state: 'failed' as const,
        spec: { description: 'f', paths: [], acceptance: [] },
        dependsOn: [],
        reviewRound: 0,
      };
      const nonFailedSubtasks = [
        {
          id: 's-merged',
          taskId: 't-123',
          planId: 'plan-1',
          key: 'S-MERGED',
          title: 'Merged subtask',
          state: 'merged' as const,
          spec: { description: 'm', paths: [], acceptance: [] },
          dependsOn: [],
          reviewRound: 0,
        },
        {
          id: 's-prog',
          taskId: 't-123',
          planId: 'plan-1',
          key: 'S-PROG',
          title: 'In progress subtask',
          state: 'in_progress' as const,
          spec: { description: 'p', paths: [], acceptance: [] },
          dependsOn: [],
          reviewRound: 0,
        },
        {
          id: 's-pend',
          taskId: 't-123',
          planId: 'plan-1',
          key: 'S-PEND',
          title: 'Pending subtask',
          state: 'pending' as const,
          spec: { description: 'pe', paths: [], acceptance: [] },
          dependsOn: [],
          reviewRound: 0,
        },
      ];

      const html = renderToString(
        <TaskBoardScreen
          tasks={[sampleTask]}
          activeTaskId="t-123"
          subtasks={[failedSubtask, ...nonFailedSubtasks]}
          onSelectTask={() => {}}
          onNewTask={() => {}}
          onRetrySubtask={() => {}}
          onSkipSubtask={() => {}}
          onReassignSubtask={() => {}}
          t={t}
        />,
      );

      expect(html).toContain(`data-testid="${TESTIDS.newTaskButton}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskState}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskCard(sampleTask.id)}"`);

      // Failed subtask renders subtaskRow, subtaskState, subtaskRetry, subtaskSkip, subtaskReassign
      expect(html).toContain(`data-testid="${TESTIDS.subtaskRow('S-FAIL')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskState('S-FAIL')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskRetry('S-FAIL')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskSkip('S-FAIL')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskReassign('S-FAIL')}"`);

      // Non-failed subtasks render subtaskRow and state, but NO retry/skip/reassign buttons
      for (const s of nonFailedSubtasks) {
        expect(html).toContain(`data-testid="${TESTIDS.subtaskRow(s.key)}"`);
        expect(html).toContain(`data-testid="${TESTIDS.subtaskState(s.key)}"`);
        expect(html).not.toContain(`data-testid="${TESTIDS.subtaskRetry(s.key)}"`);
        expect(html).not.toContain(`data-testid="${TESTIDS.subtaskSkip(s.key)}"`);
        expect(html).not.toContain(`data-testid="${TESTIDS.subtaskReassign(s.key)}"`);
      }
    });

    it('TaskCreateScreen renders all testids for task creation', () => {
      const html = renderToString(
        <TaskCreateScreen
          onSubmit={() => Promise.resolve()}
          onCancel={() => {}}
          agents={[]}
          t={t}
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.taskTitleInput}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskDescriptionInput}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskModeSelect}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskModeOption('step')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskModeOption('auto')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskCreateSubmit}"`);
    });

    it('PlanApprovalScreen renders planApprove testid', () => {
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
      expect(html).toContain(`data-testid="${TESTIDS.planApprove}"`);
    });

    it('PermissionScreen renders permissionPrompt and permissionAllowOnce testids', () => {
      const html = renderToString(
        <PermissionScreen
          request={{
            requestId: 'req-1',
            tool: 'terminal',
            command: 'npm test',
            options: [
              { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once', duration: 'once' },
              { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once', duration: 'once' },
            ],
          }}
          onRespond={() => Promise.resolve()}
          t={t}
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.permissionPrompt}"`);
      expect(html).toContain(`data-testid="${TESTIDS.permissionAllowOnce}"`);
    });

    it('ResultReviewScreen renders diffOpen, reviewKeepBranch, and subtask buttons', () => {
      const failedDetail = {
        ...sampleDetail,
        subtasks: [
          {
            ...sampleDetail.subtasks[0]!,
            key: 'S-FAIL-REV',
            state: 'failed' as const,
          },
        ],
      };
      const html = renderToString(
        <ResultReviewScreen
          detail={failedDetail}
          diffs={[{ path: 'src/search.ts', status: 'modified', leftRef: 'a', rightRef: 'b' }]}
          onDecide={() => Promise.resolve()}
          onOpenDiff={() => {}}
          onOpenFile={() => {}}
          onRetrySubtask={() => {}}
          onSkipSubtask={() => {}}
          onReassignSubtask={() => {}}
          t={t}
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.diffOpen('src/search.ts')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.reviewKeepBranch}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskRow('S-FAIL-REV')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskState('S-FAIL-REV')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskRetry('S-FAIL-REV')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskSkip('S-FAIL-REV')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.subtaskReassign('S-FAIL-REV')}"`);
    });

    it('AgentsScreen renders agentsCheck testid', () => {
      const html = renderToString(
        <AgentsScreen
          agents={[]}
          onRefresh={() => Promise.resolve()}
          onCheckHealth={() => Promise.resolve()}
          t={t}
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.agentsCheck}"`);
    });
  });

  describe('task detail screen (P4.11)', () => {
    const MIN = 60_000;
    const liveTask: TaskRecord = {
      ...sampleTask,
      mode: 'auto',
      budget: { maxUsd: 5 },
      progress: { step: 'implement', subtasks: [] },
    };
    const run = (id: string, over: Partial<TaskDetail['runs'][number]>): TaskDetail['runs'][number] => ({
      id,
      taskId: 't-123',
      kind: 'implement',
      agentId: 'claude',
      state: 'succeeded',
      ...over,
    });
    const detail: TaskDetail = {
      ...sampleDetail,
      task: liveTask,
      plans: [{ ...sampleDetail.plans[0]!, status: 'approved', approvedByKind: 'ide', approvedByName: 'VS Code', body: { ...sampleDetail.plans[0]!.body, verify: ['npm test'] } }],
      subtasks: [{ ...sampleDetail.subtasks[0]!, state: 'in_review', reviewRound: 1 }],
      runs: [
        run('r-plan', { kind: 'plan', startedAt: 1_000, costUsd: 0.1 }),
        run('r-impl', { subtaskId: 's-1', startedAt: 2_000, costUsd: 0.12 }),
        run('r-rev', { subtaskId: 's-1', kind: 'review', agentId: '9router', state: 'running', startedAt: 3_000, costUsd: 0.25 }),
      ],
      reviews: [
        {
          id: 'rv-1',
          subtaskId: 's-1',
          runId: 'r-rev-0',
          round: 0,
          verdict: 'request_changes',
          body: {
            verdict: 'request_changes',
            summary: 'Needs strict parsing',
            issues: [{ severity: 'major', path: 'src/version.ts', message: 'accepts 1.2' }],
            acceptanceCheck: [],
          },
        },
      ],
    };
    let seq = 0;
    const out = (runId: string, payload: unknown) => ({
      seq: ++seq,
      taskId: 't-123',
      runId,
      type: 'run.output' as const,
      ts: 10_000 + seq,
      payload,
    });
    const longPath = 'packages/web-ui/src/screens/TaskDetailScreenWithAVeryLongName.tsx'.repeat(3);
    const events = [
      out('r-plan', { kind: 'tool_call', id: 'p1', title: 'Read', status: 'done', paths: ['src/version.ts'] }),
      out('r-impl', { kind: 'tool_call', id: 'a', title: 'Edit', status: 'done', paths: [longPath] }),
      out('r-impl', { kind: 'message', channel: 'thought', text: 'secret musing' }),
      out('r-impl', { kind: 'message', channel: 'answer', text: 'Added strict semver checks' }),
      out('r-rev', { kind: 'tool_call', id: 'b', title: 'npm test', status: 'running' }),
    ];
    const view = { taskId: 't-123', events, loading: false, legacy: false };
    const screen = (over: Partial<React.ComponentProps<typeof TaskDetailScreen>> = {}) =>
      renderToString(
        <TaskDetailScreen
          detail={detail}
          view={view}
          task={liveTask}
          now={liveTask.createdAt + 6 * MIN}
          onBack={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          onContinue={() => {}}
          onCancel={() => {}}
          onCancelRun={() => {}}
          onRetrySubtask={() => {}}
          onSkipSubtask={() => {}}
          onReassignSubtask={() => {}}
          onOpenPermission={() => {}}
          onOpenPlan={() => {}}
          onOpenResult={() => {}}
          t={t}
          {...over}
        />,
      );
    /** The element with this test id, up to its own closing tag (good enough for unnested blocks). */
    const tagOf = (html: string, testid: string): string =>
      new RegExp(`<[^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0] ?? '';
    const classesOf = (html: string, testid: string): string[] =>
      (/class="([^"]*)"/.exec(tagOf(html, testid))?.[1] ?? '').split(' ');
    const blockOf = (html: string, testid: string, next: string): string => {
      const start = html.indexOf(`data-testid="${testid}"`);
      const end = html.indexOf(`data-testid="${next}"`, start);
      return html.slice(start, end < 0 ? undefined : end);
    };

    it('detail screen renders header, steps, subtask logs', () => {
      const html = screen();
      expect(html).toContain(`data-testid="${TESTIDS.detailBack}"`);
      expect(html).toContain('Implement Search Feature');
      expect(html).toContain('orchestra/t-123');
      // $0.10 + $0.12 + $0.25 of a $5 budget, six minutes in.
      expect(html).toContain('$0.47 / $5.00');
      expect(html).toContain('6 min');
      expect(tagOf(html, TESTIDS.taskStep('t-123', 'implement'))).toContain('data-status="current"');
      expect(html).toContain(`data-testid="${TESTIDS.taskPause}"`);
      expect(html).toContain(`data-testid="${TESTIDS.taskCancel}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);

      // Past the plan step the planning block is the approved plan, collapsed, with who approved it.
      const planning = blockOf(html, TESTIDS.planningBlock, TESTIDS.subtaskBlock('S1'));
      expect(planning).toMatch(/^data-testid="planningBlock"/);
      expect(planning).toContain(t.approvedPlan);
      expect(planning).toContain('VS Code');
      expect(planning).toContain('npm test');
      expect(/<details[^>]*>/.exec(planning)?.[0]).not.toContain('open');

      const s1 = blockOf(html, TESTIDS.subtaskBlock('S1'), TESTIDS.integrationBlock);
      expect(s1).toContain('Search Index API');
      expect(s1).toContain('in_review');
      expect(s1).toContain('implement: claude');
      expect(s1).toContain('review: 9router');
      expect(s1).toContain('round 2');
      expect(s1).toContain('Edit');
      expect(s1).toContain(longPath);
      expect(s1).toContain('Added strict semver checks');
      expect(s1).toContain('npm test');
      // The review decision and its key points.
      expect(s1).toContain('request_changes');
      expect(s1).toContain('Needs strict parsing');
      expect(s1).toContain('accepts 1.2');
      // No integration yet.
      expect(html).not.toContain(`data-testid="${TESTIDS.integrationBlock}"`);
    });

    it('keeps long paths and text inside a narrow sidebar', () => {
      const html = screen({
        task: { ...liveTask, state: 'failed', failedFrom: 'running', failedReason: 'y'.repeat(200) },
      });
      expect(classesOf(html, TESTIDS.taskDetail)).toContain('min-w-0');
      expect(classesOf(html, TESTIDS.subtaskBlock('S1'))).toContain('min-w-0');
      expect(classesOf(html, TESTIDS.detailTitle)).toContain('[overflow-wrap:anywhere]');
      expect(classesOf(html, TESTIDS.taskFailedReason('t-123'))).toContain('[overflow-wrap:anywhere]');
      const items = html.match(/<[^>]*data-testid="activityItem"[^>]*>/g) ?? [];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const classes = /class="([^"]*)"/.exec(item)?.[1]?.split(' ') ?? [];
        expect(classes).toEqual(expect.arrayContaining(['min-w-0', '[overflow-wrap:anywhere]']));
      }
    });

    it('thoughts are collapsed', () => {
      const html = screen();
      const thought = /<details[^>]*data-testid="activityThought"[^>]*>[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
      expect(thought).toContain('secret musing');
      expect(/<details[^>]*>/.exec(thought)?.[0]).not.toContain('open');
    });

    it('running run has Stop', () => {
      const html = screen({
        detail: {
          ...detail,
          task: { ...liveTask, state: 'integrating' },
          runs: [...detail.runs, run('r-fix', { kind: 'integrate_fix', state: 'running', startedAt: 4_000 }), run('r-plan2', { kind: 'plan', state: 'starting' })],
        },
        task: { ...liveTask, state: 'integrating', progress: { step: 'integrate', subtasks: [] } },
      });
      expect(html).toContain(`data-testid="${TESTIDS.runCancel('r-rev')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.runCancel('r-fix')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.runCancel('r-plan2')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.runCancel('r-impl')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.runCancel('r-plan')}"`);
      expect(blockOf(html, TESTIDS.integrationBlock, 'none')).toContain(TESTIDS.runCancel('r-fix'));
    });

    it('failed task detail has Continue', () => {
      // task.get answered while the task ran; the board card (tasks[]) has seen it fail since.
      const failed: TaskRecord = {
        ...liveTask,
        state: 'failed',
        failedFrom: 'running',
        failedReason: 'orchestrator_error: boom',
        progress: { step: 'implement', subtasks: [] },
      };
      const task = detailTask([failed], 't-123', detail.task);
      expect(task).toBe(failed);
      const html = screen({ task });
      expect(html).toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
      expect(html).toContain('Internal error: boom');
      expect(tagOf(html, TESTIDS.taskStep('t-123', 'implement'))).toContain('data-status="failed"');
      expect(html).not.toContain(`data-testid="${TESTIDS.taskPause}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskCancel}"`);
      // An older core: no failedFrom, no Continue.
      const old = screen({ task: { ...failed, failedFrom: undefined } });
      expect(old).not.toContain(`data-testid="${TESTIDS.taskContinue('t-123')}"`);
      // Without a card the fetched task is used, and only when it is the one shown.
      expect(detailTask([], 't-123', detail.task)).toBe(detail.task);
      expect(detailTask([], 't-other', detail.task)).toBeUndefined();
    });

    it('integration block shows the verify result, the failing command and its log, and links to the result', () => {
      const integration = [
        { seq: 90, taskId: 't-123', type: 'integration.result' as const, ts: 20_000, payload: { scope: 'command', ok: false, attempt: 1, command: 'npm test', exitCode: 1, logPath: '/data/logs/verify-1.log' } },
        { seq: 91, taskId: 't-123', type: 'integration.result' as const, ts: 20_001, payload: { scope: 'attempt', ok: false, attempt: 1, commands: ['npm test'], failed: 'npm test' } },
      ];
      const review = { ...liveTask, state: 'awaiting_user_review' as const, progress: { step: 'result' as const, subtasks: [] } };
      const html = screen({
        detail: { ...detail, runs: [...detail.runs, run('r-fix', { kind: 'integrate_fix', startedAt: 4_000 })] },
        view: { ...view, events: [...events, ...integration] },
        task: review,
      });
      const block = blockOf(html, TESTIDS.integrationBlock, 'none');
      expect(block).toContain(t.verifyFailedText);
      expect(block).toContain('npm test');
      expect(block).toContain('/data/logs/verify-1.log');
      expect(block).toContain('integrate_fix: 1');
      expect(block).toContain(`data-testid="${TESTIDS.openResult}"`);
    });

    it('a pending permission has a button to answer it', () => {
      const requested = { seq: 80, taskId: 't-123', runId: 'r-rev', type: 'permission.requested' as const, ts: 1, payload: { requestId: 'q-1', tool: 'terminal', options: [] } };
      const html = screen({ view: { ...view, events: [...events, requested] } });
      expect(html).toContain(`data-testid="${TESTIDS.permissionOpen('q-1')}"`);
      const resolved = { seq: 81, taskId: 't-123', runId: 'r-rev', type: 'permission.resolved' as const, ts: 2, payload: { requestId: 'q-1', tool: 'terminal', decision: 'allow_once', decidedBy: 'user', clientName: 'IntelliJ' } };
      const done = screen({ view: { ...view, events: [...events, requested, resolved] } });
      expect(done).not.toContain(`data-testid="${TESTIDS.permissionOpen('q-1')}"`);
      expect(done).toContain('IntelliJ');
    });

    it('an older core shows each run’s final answer; nothing loaded yet shows loading', () => {
      const legacy = screen({
        detail: { ...detail, runs: [run('r-impl', { subtaskId: 's-1', finalText: 'final words' })] },
        view: { ...view, events: [], legacy: true },
      });
      expect(legacy).toContain('final words');
      expect(legacy).toContain(t.legacyLog);
      // A live event after the screen opened on an older core keeps the final answers (fix round 1, I1).
      const live = screen({
        detail: { ...detail, runs: [run('r-impl', { subtaskId: 's-1', finalText: 'final words' })] },
        view: {
          ...view,
          legacy: true,
          events: [{ seq: 99, taskId: 't-123', type: 'task.state_changed' as const, ts: 1, payload: { to: 'paused' } }],
        },
      });
      expect(live).toContain('final words');
      expect(screen({ detail: null })).toContain(t.detailLoading);
      expect(screen({ view: null })).toContain(t.detailLoading);
    });

    it("an agent's own plan is a folded checklist (fix round 1, I2)", () => {
      const html = screen({
        view: {
          ...view,
          events: [
            ...events,
            out('r-impl', {
              kind: 'plan',
              entries: [
                { content: `Rewrite ${longPath}`, status: 'completed' },
                { content: 'Run the tests', status: 'pending' },
              ],
            }),
          ],
        },
      });
      const plan = /<details[^>]*data-testid="activityAgentPlan"[^>]*>[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
      expect(plan).toContain('Agent plan: 1/2 done');
      expect(plan).toContain('Run the tests');
      expect(plan).toContain(longPath);
      const tag = /<details[^>]*>/.exec(plan)?.[0] ?? '';
      expect(tag).not.toContain('open');
      expect(/class="([^"]*)"/.exec(tag)?.[1]?.split(' ')).toEqual(
        expect.arrayContaining(['min-w-0', '[overflow-wrap:anywhere]']),
      );
      expect(translations.vi.agentPlan).toContain('{done}');
    });

    it('the Activity tab is gone from the nav', () => {
      const bridge = createMockBridge();
      const html = renderToString(<App store={createOrchestraStore({ client: new WebUiRpcClient(bridge), bridge })} />);
      expect(html).toContain(`data-testid="${TESTIDS.navTab('board')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.navTab('task')}"`);
    });
  });

  describe('pause and resume (P2.17)', () => {
    /** The opening tag of the element with this data-testid, or undefined. */
    const tagOf = (html: string, testId: string): string | undefined =>
      html.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0];
    const budgetPause = { reason: 'budget_exceeded: usd', metric: 'usd' as const, current: 5.88, limit: 5 };
    const board = (state: TaskRecord['state'], pauses = {}) =>
      renderToString(
        <TaskBoardScreen
          tasks={[{ ...sampleTask, state }]}
          pauses={pauses}
          onSelectTask={() => {}}
          onNewTask={() => {}}
          onPauseTask={() => {}}
          onResumeTask={() => {}}
          t={t}
        />,
      );

    it.each(['planning', 'running', 'integrating'] as const)('a %s task card offers Pause and no Resume', (state) => {
      const html = board(state);
      expect(html).toContain(`data-testid="${TESTIDS.taskPause}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskResume}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskPausedReason}"`);
    });

    it('a paused task card offers Resume, no Pause, and shows the pause reason', () => {
      const html = board('paused', { 't-123': { reason: 'user pause' } });
      expect(html).toContain(`data-testid="${TESTIDS.taskResume}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.taskPause}"`);
      expect(html).toContain('Paused by user');
      // A user pause resumes without a budget: no budget input.
      expect(html).not.toContain(`data-testid="${TESTIDS.taskBudgetInput}"`);
      expect(tagOf(html, TESTIDS.taskResume)).not.toContain('disabled=""');
    });

    it.each(['completed', 'awaiting_user_review', 'awaiting_plan_approval', 'failed'] as const)(
      'a %s task card offers neither Pause nor Resume',
      (state) => {
        const html = board(state);
        expect(html).not.toContain(`data-testid="${TESTIDS.taskPause}"`);
        expect(html).not.toContain(`data-testid="${TESTIDS.taskResume}"`);
      },
    );

    it('a budget pause shows the amounts, and a budget input pre-filled with ceil(current) + limit', () => {
      const html = board('paused', { 't-123': budgetPause });
      expect(html).toContain(`data-testid="${TESTIDS.taskPausedReason}"`);
      expect(html).toContain('Budget exceeded: $5.88 of $5.00');
      expect(html).toContain('New budget (USD)');
      const input = tagOf(html, TESTIDS.taskBudgetInput);
      expect(input).toContain('type="number"');
      expect(input).toContain('value="11"');
      expect(tagOf(html, TESTIDS.taskResume)).not.toContain('disabled=""');
    });

    it('formats token and duration pauses in their own units', () => {
      expect(pausedReasonText({ reason: 'budget_exceeded: tokens', metric: 'tokens', current: 12000, limit: 10000 }, t)).toBe(
        'Budget exceeded: 12000 tokens of 10000 tokens',
      );
      expect(pausedReasonText({ reason: 'budget_exceeded: duration', metric: 'duration', current: 620, limit: 600 }, t)).toBe(
        'Budget exceeded: 620 s of 600 s',
      );
      expect(pausedReasonText({ reason: 'user pause' }, t)).toBe('Paused by user');
      expect(pausedReasonText({ reason: 'something else' }, t)).toBe('Paused: something else');
      expect(pausedReasonText(undefined, t)).toBe('Paused');
      expect(pausedReasonText(budgetPause, translations.vi)).toBe('Vượt ngân sách: $5.88 trên $5.00');
      // Sub-cent limits keep their digits instead of rounding to a misleading $0.01.
      expect(pausedReasonText({ metric: 'usd', current: 0.02, limit: 0.015 }, t)).toBe('Budget exceeded: $0.02 of $0.015');
    });

    it('pre-fills ceil(current) + limit for each metric', () => {
      expect(budgetPrefill(budgetPause)).toBe(11);
      expect(budgetPrefill({ metric: 'usd', current: 0.02, limit: 0.015 })).toBe(1.015);
      expect(budgetPrefill({ metric: 'tokens', current: 12000, limit: 10000 })).toBe(22000);
      expect(budgetPrefill({ metric: 'duration', current: 620, limit: 600 })).toBe(1220);
    });

    it('resumes a budget pause with the raised limit of its metric, a user pause without a budget', () => {
      expect(resumeBudget(budgetPause, 11)).toEqual({ maxUsd: 11 });
      expect(resumeBudget({ metric: 'tokens', current: 12000, limit: 10000 }, 22000)).toEqual({ maxTokens: 22000 });
      expect(resumeBudget({ metric: 'duration', current: 620, limit: 600 }, 1220)).toEqual({ maxDurationSec: 1220 });
      expect(resumeBudget({ reason: 'user pause' }, 11)).toBeUndefined();
      expect(resumeBudget(undefined, 11)).toBeUndefined();
    });

    it('disables Resume with a hint when the new budget is not above the current spend', () => {
      for (const value of ['5', '5.88', '', 'abc']) {
        const html = renderToString(
          <TaskControlsView
            state="paused"
            pause={budgetPause}
            value={value}
            onValueChange={() => {}}
            onPause={() => {}}
            onResume={() => {}}
            t={t}
          />,
        );
        expect(tagOf(html, TESTIDS.taskResume), value).toContain('disabled=""');
        expect(html, value).toContain('Must be more than $5.88');
      }
      const ok = renderToString(
        <TaskControlsView
          state="paused"
          pause={budgetPause}
          value="5.89"
          onValueChange={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          t={t}
        />,
      );
      expect(tagOf(ok, TESTIDS.taskResume)).not.toContain('disabled=""');
      expect(ok).not.toContain('Must be more than');
      expect(canResume(budgetPause, 5.88)).toBe(false);
      expect(canResume(budgetPause, 5.89)).toBe(true);
      expect(canResume({ reason: 'user pause' }, Number.NaN)).toBe(true);
    });

    it('the result screen header has the same controls', () => {
      const running = renderToString(
        <ResultReviewScreen
          detail={sampleDetail}
          diffs={[]}
          onDecide={() => Promise.resolve()}
          onOpenDiff={() => {}}
          onOpenFile={() => {}}
          onPauseTask={() => {}}
          onResumeTask={() => {}}
          t={t}
        />,
      );
      expect(running).toContain(`data-testid="${TESTIDS.taskPause}"`);

      const paused = renderToString(
        <ResultReviewScreen
          detail={{ ...sampleDetail, task: { ...sampleTask, state: 'paused' } }}
          pause={budgetPause}
          diffs={[]}
          onDecide={() => Promise.resolve()}
          onOpenDiff={() => {}}
          onOpenFile={() => {}}
          onPauseTask={() => {}}
          onResumeTask={() => {}}
          t={t}
        />,
      );
      expect(paused).toContain(`data-testid="${TESTIDS.taskResume}"`);
      expect(paused).toContain('Budget exceeded: $5.88 of $5.00');
      expect(tagOf(paused, TESTIDS.taskBudgetInput)).toContain('value="11"');
    });

    it('puts the controls in their own full-width rows, apart from the id/badge row (P2.18, L80)', () => {
      const html = board('paused', { 't-123': budgetPause });
      const controls = tagOf(html, TESTIDS.taskControls);
      expect(controls).toContain('w-full');
      const actions = tagOf(html, TESTIDS.taskControlsActions);
      expect(actions).toContain('w-full');
      // Resume sits inside the actions row, and the budget input is not in that row.
      const actionsStart = html.indexOf(actions!);
      const actionsHtml = html.slice(actionsStart, html.indexOf('</div>', actionsStart));
      expect(actionsHtml).toContain(`data-testid="${TESTIDS.taskResume}"`);
      expect(actionsHtml).not.toContain(`data-testid="${TESTIDS.taskBudgetInput}"`);
      // The controls block comes after the id/badge row has closed, not inside it.
      expect(html.indexOf(controls!)).toBeGreaterThan(html.indexOf(`data-testid="${TESTIDS.taskState}"`));
      // The id row can shrink and wrap a long id instead of widening the card.
      expect(tagOf(html, TESTIDS.taskIdRow)).toMatch(/min-w-0/);
      expect(html).toMatch(/break-all[^>]*>t-123</);
    });

    it('disables Resume with a loading hint while the pause info of a paused task is unknown (P2.18, L81)', () => {
      const loading = renderToString(
        <TaskControlsView
          state="paused"
          pause={undefined}
          value=""
          onValueChange={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          t={t}
        />,
      );
      expect(tagOf(loading, TESTIDS.taskResume)).toContain('disabled=""');
      expect(loading).toContain(t.pauseInfoLoading);
      // Known but empty (the replay found nothing): Resume works without a budget.
      const known = renderToString(
        <TaskControlsView
          state="paused"
          pause={{}}
          value=""
          onValueChange={() => {}}
          onPause={() => {}}
          onResume={() => {}}
          t={t}
        />,
      );
      expect(tagOf(known, TESTIDS.taskResume)).not.toContain('disabled=""');
      expect(known).not.toContain(t.pauseInfoLoading);
    });

    it('uses the elapsed time since the task was created for a duration pause (P2.18, L83)', () => {
      const pause = { metric: 'duration' as const, current: 620, limit: 600 };
      const createdAt = 1_000_000;
      // Paused at 620 s, now 900 s after creation: the pre-fill and the check use 900.
      const now = createdAt + 900_500;
      expect(effectiveCurrent(pause, createdAt, now)).toBe(900);
      expect(budgetPrefill(pause, createdAt, now)).toBe(1500);
      expect(canResume(pause, 899, createdAt, now)).toBe(false);
      expect(canResume(pause, 901, createdAt, now)).toBe(true);
      // Never below what the core reported, and other metrics are untouched.
      expect(effectiveCurrent(pause, createdAt, createdAt + 10_000)).toBe(620);
      expect(effectiveCurrent(budgetPause, createdAt, now)).toBe(5.88);
      expect(budgetPrefill(budgetPause, createdAt, now)).toBe(11);
    });

    it('has every string in Vietnamese too', () => {
      expect(Object.keys(translations.vi).sort()).toEqual(Object.keys(translations.en).sort());
    });
  });

  describe('Continue dialog (P4.12)', () => {
    const agent = (id: string, roles: Array<'planner' | 'implementer'>, ready = true) => ({
      id,
      transport: 'acp' as const,
      roles,
      health: { ready, installed: true, authenticated: true as const },
    });
    const agents = [
      { ...agent('claude', ['planner']), models: [{ id: 'opus', tier: 'quality' as const, provider: 'anthropic' }] },
      agent('agy', ['planner', 'implementer'], false),
      agent('codex', ['implementer']),
      agent('gemini', ['planner']),
    ];
    const view = (
      step: ContinueStep,
      extra: { planner?: PickerValue; budget?: string; busy?: boolean; task?: Partial<TaskRecord> } = {},
    ) =>
      renderToString(
        <ContinueDialogView
          step={step}
          task={{ title: 'Fix the parser', failedReason: 'main_repo_modified', createdAt: 0, ...extra.task }}
          agents={agents}
          planner={extra.planner}
          onPlannerChange={() => {}}
          budget={extra.budget ?? ''}
          onBudgetChange={() => {}}
          busy={extra.busy ?? false}
          onSubmit={() => {}}
          onClose={() => {}}
          t={t}
        />,
      );

    it('confirm_main_repo shows the reason, every changed file and the new baseline, then confirms', () => {
      const html = view({
        ok: false,
        need: 'confirm_main_repo',
        changedFiles: ['src/a.ts', 'docs/very/long/path/that/must/wrap/in/a/narrow/sidebar.md'],
      });
      expect(html).toContain(`data-testid="${TESTIDS.continueDialog}"`);
      expect(html).toContain(t.failMainRepoModified);
      expect(html).toContain(`data-testid="${TESTIDS.continueChangedFile(0)}"`);
      expect(html).toContain('src/a.ts');
      expect(html).toContain(`data-testid="${TESTIDS.continueChangedFile(1)}"`);
      expect(html).toContain('Continue will take the current main repo as the new baseline');
      expect(html).toContain(`data-testid="${TESTIDS.continueConfirm}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.agentPicker('continue')}"`);
      // Paths wrap inside a narrow sidebar.
      expect(html).toContain('min-w-0 [overflow-wrap:anywhere]');
    });

    it('names the task it continues', () => {
      const html = view({ ok: false, need: 'confirm_main_repo', changedFiles: [] });
      expect(html).toContain(`data-testid="${TESTIDS.continueTaskTitle}"`);
      expect(html).toContain('Fix the parser');
      expect(view({ need: 'planner' })).toContain('Fix the parser');
    });

    it('a late result for another task does not replace the open dialog', () => {
      const open = { taskId: 'task-b', step: { need: 'planner' } as ContinueStep };
      const late = {
        taskId: 'task-a',
        step: { ok: false, need: 'confirm_main_repo', changedFiles: [] } as ContinueStep,
      };
      expect(openContinueDialog(open, late)).toBe(open);
      expect(openContinueDialog(null, late)).toBe(late);
    });

    it('the default model option says the stored plan pin stays while its planner is chosen', () => {
      const task = { models: { plan: { agent: 'claude', model: 'opus' } } };
      expect(keptPlanModel(task, { agent: 'claude', model: '' })).toBe('opus');
      // Another planner (the core drops the pin), no pin, or no planner chosen: the default is the default.
      expect(keptPlanModel(task, { agent: 'gemini', model: '' })).toBeUndefined();
      expect(keptPlanModel({}, { agent: 'claude', model: '' })).toBeUndefined();
      expect(keptPlanModel({ models: { plan: { model: 'opus' } } }, { agent: 'claude', model: '' })).toBeUndefined();

      const kept = view({ need: 'planner' }, { planner: { agent: 'claude', model: '' }, task });
      expect(kept).toContain(t.pickerKeepModel.replace('{model}', 'opus'));
      expect(kept).not.toContain(t.pickerDefaultModel);
      const fresh = view({ need: 'planner' }, { planner: { agent: 'claude', model: '' } });
      expect(fresh).toContain(t.pickerDefaultModel);
      expect(fresh).not.toContain(t.pickerKeepModel.replace('{model}', 'opus'));
      expect(translations.vi.pickerKeepModel).toContain('{model}');
    });

    it('confirm_main_repo with unknown changed files says so and still needs the confirmation', () => {
      const html = view({
        ok: false,
        need: 'confirm_main_repo',
        changedFiles: [],
        changedFilesUnknown: true,
      });
      expect(html).toContain(t.continueChangedUnknown);
      expect(html).not.toContain(`data-testid="${TESTIDS.continueChangedFile(0)}"`);
      expect(html).toContain(`data-testid="${TESTIDS.continueConfirm}"`);
    });

    it('confirm sends confirmMainRepo, on top of what was chosen before', () => {
      const step: ContinueStep = { ok: false, need: 'confirm_main_repo', changedFiles: ['a.ts'] };
      expect(continueOptions({ plannerAgent: 'claude' }, step, { planner: undefined, budget: '' })).toEqual({
        plannerAgent: 'claude',
        confirmMainRepo: true,
      });
    });

    it('budget shows the input prefilled with the raised limit and sends it as the metric budget', () => {
      const step: ContinueStep = { ok: false, need: 'budget', metric: 'usd', current: 5.88, limit: 5 };
      const html = view(step, { budget: '11' });
      expect(html).toContain(`data-testid="${TESTIDS.continueBudgetInput}"`);
      expect(html).toContain('value="11"');
      expect(html).toContain('$5.88');
      expect(html).toContain(t.budgetInputUsd);
      expect(html).not.toContain(t.budgetInputHint.replace('{current}', '$5.88'));
      expect(continueOptions({}, step, { planner: undefined, budget: '11' })).toEqual({ budget: { maxUsd: 11 } });
      const tokens: ContinueStep = { ok: false, need: 'budget', metric: 'tokens', current: 900, limit: 1000 };
      expect(continueOptions({}, tokens, { planner: undefined, budget: '2000' })).toEqual({ budget: { maxTokens: 2000 } });
      // A limit that does not beat the spend shows the hint and cannot be sent.
      const low = view(step, { budget: '5' });
      expect(low).toContain(t.budgetInputHint.replace('{current}', '$5.88'));
      const submit = /<button[^>]*data-testid="continueSubmit"[^>]*>/.exec(low)?.[0] ?? '';
      expect(submit).toContain('disabled');
    });

    it('missing_branches lists the branches and offers only Close', () => {
      const html = view({ ok: false, need: 'missing_branches', branches: ['orchestra/t-1/s-2', 'orchestra/t-1/s-3'] });
      expect(html).toContain('orchestra/t-1/s-2');
      expect(html).toContain('orchestra/t-1/s-3');
      expect(html).toContain(t.continueMissingBranches);
      expect(html).toContain(`data-testid="${TESTIDS.continueClose}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.continueSubmit}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.continueConfirm}"`);
      expect(html).toContain('min-w-0 [overflow-wrap:anywhere]');
    });

    it('planner step for a planning failure: the select offers ready planners and starts on the task planner', () => {
      expect(needsPlanner({ failedFrom: 'planning' })).toBe(true);
      expect(needsPlanner({ failedFrom: 'draft' })).toBe(true);
      expect(needsPlanner({ failedFrom: 'running' })).toBe(false);
      expect(needsPlanner({})).toBe(false);

      const html = view({ need: 'planner' }, { planner: { agent: 'claude', model: '' } });
      expect(html).toContain(`data-testid="${TESTIDS.agentPicker('continue')}"`);
      expect(html).toContain('<option value="claude" selected');
      expect(html).toContain('<option value="gemini"');
      // Not ready (agy) and not a planner (codex): not offered.
      expect(html).not.toContain('value="agy"');
      expect(html).not.toContain('value="codex"');

      expect(defaultPlanner({ plannerAgent: 'claude' }, agents)).toEqual({ agent: 'claude', model: '' });
      expect(defaultPlanner({ plannerAgent: 'agy' }, agents)).toBeUndefined();
      expect(defaultPlanner({}, agents)).toBeUndefined();
      // The task's own plan pin stays selected while its planner does.
      expect(
        defaultPlanner({ plannerAgent: 'claude', models: { plan: { agent: 'claude', model: 'opus' } } }, agents),
      ).toEqual({ agent: 'claude', model: 'opus' });

      const step: ContinueStep = { need: 'planner' };
      // R5: a new planner alone sends no plan pin (the core drops the old one); a chosen model sends one.
      expect(continueOptions({}, step, { planner: { agent: 'gemini', model: '' }, budget: '' })).toEqual({
        plannerAgent: 'gemini',
      });
      expect(continueOptions({}, step, { planner: { agent: 'gemini', model: 'g-pro' }, budget: '' })).toEqual({
        plannerAgent: 'gemini',
        models: { plan: { agent: 'gemini', model: 'g-pro' } },
      });
      expect(continueOptions({}, step, { planner: undefined, budget: '' })).toEqual({});
    });
  });

  describe('Continue dialog pins step (P5.10)', () => {
    const models = { implement: { agent: 'claude', model: 'm1' }, review: { agent: 'codex', model: 'm2' } };
    const pinsView = (clear?: Array<'implement' | 'review' | 'plan'>) =>
      renderToString(
        <ContinueDialogView
          step={{ need: 'pins' }}
          task={{ title: 'T', createdAt: 0, models }}
          agents={[]}
          planner={undefined}
          onPlannerChange={() => {}}
          budget=""
          onBudgetChange={() => {}}
          {...(clear ? { clear } : {})}
          busy={false}
          onSubmit={() => {}}
          onClose={() => {}}
          t={t}
        />,
      );

    it('firstContinueStep: pins first, then the planner, else no dialog', () => {
      expect(firstContinueStep({ failedFrom: 'planning', models })).toEqual({ need: 'pins' });
      expect(firstContinueStep({ failedFrom: 'running', models })).toEqual({ need: 'pins' });
      expect(firstContinueStep({ failedFrom: 'planning' })).toEqual({ need: 'planner' });
      expect(firstContinueStep({ failedFrom: 'planning', models: {} })).toEqual({ need: 'planner' });
      expect(firstContinueStep({ failedFrom: 'running' })).toBeUndefined();
      expect(firstContinueStep({ failedFrom: 'running', models: {} })).toBeUndefined();
      expect(firstContinueStep(undefined)).toBeUndefined();
    });

    it('continueOptions sends clearModels for the cleared kinds and omits it when none', () => {
      const step: ContinueStep = { need: 'pins' };
      const input = { planner: undefined, budget: '' };
      expect(continueOptions({}, step, { ...input, clear: ['review'] })).toEqual({ clearModels: ['review'] });
      expect(continueOptions({}, step, { ...input, clear: [] })).toEqual({});
      expect('clearModels' in continueOptions({}, step, { ...input, clear: [] })).toBe(false);
    });

    it('a plan pin cleared first is not also cleared when the planner step pins a model anew', () => {
      const planner: ContinueStep = { need: 'planner' };
      const base = { clearModels: ['plan', 'review'] as Array<'plan' | 'review'> };
      expect(
        continueOptions(base, planner, { planner: { agent: 'gemini', model: 'g-pro' }, budget: '' }),
      ).toEqual({
        clearModels: ['review'],
        plannerAgent: 'gemini',
        models: { plan: { agent: 'gemini', model: 'g-pro' } },
      });
      expect(
        continueOptions({ clearModels: ['plan'] }, planner, {
          planner: { agent: 'gemini', model: 'g-pro' },
          budget: '',
        }),
      ).not.toHaveProperty('clearModels');
      // No model chosen: the plan pin stays cleared.
      expect(continueOptions(base, planner, { planner: { agent: 'gemini', model: '' }, budget: '' })).toEqual({
        ...base,
        plannerAgent: 'gemini',
      });
    });

    it('keptPlanModel is undefined once the plan pin is cleared', () => {
      const task = { models: { plan: { agent: 'claude', model: 'opus' } } };
      expect(keptPlanModel(task, { agent: 'claude', model: '' }, ['plan'])).toBeUndefined();
      expect(keptPlanModel(task, { agent: 'claude', model: '' }, ['review'])).toBe('opus');
      expect(keptPlanModel(task, { agent: 'claude', model: '' }, [])).toBe('opus');
    });

    it('the planner step after clearing the plan pin no longer shows its model as kept', () => {
      const task = { models: { plan: { agent: 'claude', model: 'opus' } } };
      const claude = {
        id: 'claude',
        transport: 'acp' as const,
        roles: ['planner' as const],
        health: { ready: true, installed: true, authenticated: true as const },
        models: [{ id: 'opus', provider: 'anthropic' }],
      };
      const html = renderToString(
        <ContinueDialogView
          step={{ need: 'planner' }}
          task={{ title: 'T', createdAt: 0, ...task }}
          agents={[claude]}
          planner={{ agent: 'claude', model: '' }}
          onPlannerChange={() => {}}
          budget=""
          onBudgetChange={() => {}}
          clear={['plan']}
          busy={false}
          onSubmit={() => {}}
          onClose={() => {}}
          t={t}
        />,
      );
      expect(html).toContain(t.pickerDefaultModel);
      expect(html).not.toContain(t.pickerKeepModel.replace('{model}', 'opus'));
    });

    it('lists one row per pinned kind with its agent and model, Keep selected by default', () => {
      const html = pinsView();
      expect(html).toContain(t.pinsTitle);
      expect(html).toContain(`data-testid="${TESTIDS.continuePin('implement')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.continuePin('review')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.continuePin('plan')}"`);
      expect(html).toContain('claude');
      expect(html).toContain('m1');
      expect(html).toContain('codex');
      expect(html).toContain('m2');
      expect(html).toContain(t.pinKeep);
      expect(html).toContain(t.pinClear);
      const clearRadio = /<input[^>]*data-testid="continuePinClear-review"[^>]*>/.exec(html)?.[0] ?? '';
      expect(clearRadio).not.toBe('');
      expect(clearRadio).not.toContain('checked');
      const keepRadio = /<input[^>]*data-testid="continuePinKeep-review"[^>]*>/.exec(html)?.[0] ?? '';
      expect(keepRadio).toContain('checked');
      expect(html).toContain(`data-testid="${TESTIDS.continueSubmit}"`);
      expect(html).toContain('min-w-0');
      expect(html).toContain('[overflow-wrap:anywhere]');
    });

    it('a cleared kind has Unpin selected', () => {
      const html = pinsView(['review']);
      const clearRadio = /<input[^>]*data-testid="continuePinClear-review"[^>]*>/.exec(html)?.[0] ?? '';
      expect(clearRadio).toContain('checked');
      const other = /<input[^>]*data-testid="continuePinClear-implement"[^>]*>/.exec(html)?.[0] ?? '';
      expect(other).not.toContain('checked');
    });

    it('has the strings in English and Vietnamese', () => {
      expect(translations.en.pinsTitle).toBe('Pinned models');
      expect(translations.en.pinKeep).toBe('Keep');
      expect(translations.en.pinClear).toBe('Unpin (use default)');
      expect(translations.vi.pinsTitle).toBe('Model đã ghim');
      expect(translations.vi.pinKeep).toBe('Giữ');
      expect(translations.vi.pinClear).toBe('Bỏ ghim (dùng mặc định)');
    });
  });

  describe('Agent and model picker (P4.13)', () => {
    const mkAgent = (
      id: string,
      roles: Array<'planner' | 'implementer' | 'reviewer'>,
      health: { ready: boolean; authenticated: boolean | 'unknown' },
      models?: Array<{ id: string; tier?: 'quality' | 'balanced' | 'fast'; provider: string; cooldownUntil?: number }>,
    ) => ({
      id,
      transport: 'acp' as const,
      roles,
      health: { ready: health.ready, installed: health.ready, authenticated: health.authenticated },
      ...(models ? { models } : {}),
    });
    const agents = [
      mkAgent('agy', ['planner', 'implementer'], { ready: false, authenticated: 'unknown' }, [
        { id: 'gemini-pro', tier: 'quality', provider: 'google' },
      ]),
      mkAgent('claude', ['planner', 'implementer', 'reviewer'], { ready: true, authenticated: true }, [
        { id: 'opus-5', tier: 'quality', provider: 'anthropic' },
        { id: 'haiku-5', tier: 'fast', provider: 'anthropic' },
        { id: 'no-tier', provider: 'anthropic' },
      ]),
      mkAgent('broken', ['planner'], { ready: false, authenticated: false }, [
        { id: 'broken-model', tier: 'fast', provider: 'x' },
      ]),
      mkAgent('codex', ['implementer'], { ready: true, authenticated: true }),
    ];

    it('picker lists models of the chosen agent with tiers', () => {
      const html = renderToString(
        <AgentModelPicker
          agents={agents}
          role="planner"
          value={{ agent: 'claude', model: 'haiku-5' }}
          onChange={() => {}}
          t={t}
          name="planner"
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.agentPicker('planner')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.modelPicker('planner')}"`);
      expect(html).toContain('opus-5 (quality)');
      expect(html).toContain('haiku-5 (fast)');
      expect(html).toContain('>no-tier<');
      expect(html).toContain(t.pickerDefaultModel);
      expect(html).toContain('<option value="haiku-5" selected');
      // The models of another agent are not offered.
      expect(html).not.toContain('gemini-pro');
      // Healthy before never-checked, the never-checked one marked, the unhealthy one left out, other roles left out.
      expect(html.indexOf('value="claude"')).toBeLessThan(html.indexOf('value="agy"'));
      expect(html).toContain(`agy (acp) - ${t.pickerHealthUnknown}`);
      expect(html).not.toContain('value="broken"');
      expect(html).not.toContain('value="codex"');
      // Narrow sidebar: the selects may shrink.
      const selects = html.match(/<select [^>]*>/g) ?? [];
      expect(selects).toHaveLength(2);
      expect(selects.every((s) => s.includes('min-w-0'))).toBe(true);
      expect(html).toContain('grid min-w-0');
    });

    it('offers no model select for the default agent or an agent without models (older core)', () => {
      const none = renderToString(
        <AgentModelPicker agents={agents} role="implementer" value={undefined} onChange={() => {}} t={t} name="x" />,
      );
      expect(none).toContain(`data-testid="${TESTIDS.agentPicker('x')}"`);
      expect(none).not.toContain(`data-testid="${TESTIDS.modelPicker('x')}"`);
      const old = renderToString(
        <AgentModelPicker
          agents={agents}
          role="implementer"
          value={{ agent: 'codex', model: '' }}
          onChange={() => {}}
          t={t}
          name="x"
        />,
      );
      expect(old).not.toContain(`data-testid="${TESTIDS.modelPicker('x')}"`);
    });

    it('keeps an unhealthy agent that is already chosen; classifies health', () => {
      expect(healthKindOf(agents[0]!)).toBe('unknown');
      expect(healthKindOf(agents[1]!)).toBe('healthy');
      expect(healthKindOf(agents[2]!)).toBe('unhealthy');
      expect(selectableAgents(agents, 'planner').map((a) => a.id)).toEqual(['claude', 'agy']);
      expect(selectableAgents(agents, 'planner', 'broken').map((a) => a.id)).toEqual(['claude', 'agy', 'broken']);
    });

    it('agent and model changes keep the pin consistent; the default leaves it out', () => {
      expect(pickAgent(undefined, 'claude')).toEqual({ agent: 'claude', model: '' });
      expect(pickAgent({ agent: 'claude', model: 'opus-5' }, 'agy')).toEqual({ agent: 'agy', model: '' });
      expect(pickAgent({ agent: 'claude', model: 'opus-5' }, 'claude')).toEqual({ agent: 'claude', model: 'opus-5' });
      expect(pickAgent({ agent: 'claude', model: 'opus-5' }, '')).toBeUndefined();
      expect(pickModel({ agent: 'claude', model: '' }, 'opus-5')).toEqual({ agent: 'claude', model: 'opus-5' });
      expect(pickModel({ agent: 'claude', model: 'opus-5' }, '')).toEqual({ agent: 'claude', model: '' });
      expect(pickModel(undefined, 'opus-5')).toBeUndefined();
      expect(pinOf({ agent: 'claude', model: '' })).toBeUndefined();
      expect(pinOf({ agent: 'claude', model: 'opus-5' })).toEqual({ agent: 'claude', model: 'opus-5' });
    });

    it('create sends plannerAgent and models', () => {
      expect(pickedPins(undefined, {})).toEqual({});
      // An agent alone is a plannerAgent and no pin.
      expect(pickedPins({ agent: 'claude', model: '' }, {})).toEqual({ plannerAgent: 'claude' });
      expect(
        pickedPins(
          { agent: 'claude', model: 'opus-5' },
          {
            implement: { agent: 'codex', model: 'gpt-x' },
            review: { agent: 'claude', model: '' },
            fix: undefined,
          },
        ),
      ).toEqual({
        plannerAgent: 'claude',
        models: { plan: { agent: 'claude', model: 'opus-5' }, implement: { agent: 'codex', model: 'gpt-x' } },
      });
      expect(pickedPins(undefined, { review: { agent: 'claude', model: 'haiku-5' } })).toEqual({
        models: { review: { agent: 'claude', model: 'haiku-5' } },
      });
    });

    it('the create screen has a planner picker and a collapsed Advanced section', () => {
      const html = renderToString(
        <TaskCreateScreen onSubmit={() => Promise.resolve()} onCancel={() => {}} agents={agents} t={t} />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.agentPicker('planner')}"`);
      expect(html).toContain(`data-testid="${TESTIDS.createAdvancedToggle}"`);
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain(`data-testid="${TESTIDS.createAdvanced}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.agentPicker('implement')}"`);
      const vi = renderToString(
        <TaskCreateScreen onSubmit={() => Promise.resolve()} onCancel={() => {}} agents={agents} t={translations.vi} />,
      );
      expect(vi).toContain(translations.vi.advancedLabel);
    });

    it('Advanced is hidden when no agent lists models (older core); an agent alone cannot be chosen there', () => {
      const old = [
        mkAgent('claude', ['planner', 'implementer', 'reviewer'], { ready: true, authenticated: true }),
        mkAgent('codex', ['implementer'], { ready: true, authenticated: true }),
      ];
      expect(hasPinnableModels(old)).toBe(false);
      expect(hasPinnableModels(agents)).toBe(true);
      // An agent that only has models but is unhealthy pins nothing either.
      expect(hasPinnableModels([agents[2]!])).toBe(false);
      const html = renderToString(
        <TaskCreateScreen onSubmit={() => Promise.resolve()} onCancel={() => {}} agents={old} t={t} />,
      );
      expect(html).not.toContain(`data-testid="${TESTIDS.createAdvancedToggle}"`);
      // The planner picker stays: an agent alone is a plannerAgent.
      expect(html).toContain(`data-testid="${TESTIDS.agentPicker('planner')}"`);
    });

    it('a picker that requires a model offers only agents with models, picks the first model and has no default model', () => {
      const html = renderToString(
        <AgentModelPicker
          agents={agents}
          role="implementer"
          value={{ agent: 'claude', model: 'opus-5' }}
          onChange={() => {}}
          t={t}
          name="implement"
          requireModel
        />,
      );
      // codex lists no models: not offered; claude and agy are.
      expect(html).not.toContain('value="codex"');
      expect(html).toContain('value="claude"');
      expect(html).toContain('value="agy"');
      // The agent select keeps its default, the model select has none.
      const model = /<select [^>]*modelPicker-implement[^>]*>(.*?)<\/select>/.exec(html)?.[1] ?? '';
      expect(model).not.toContain(t.pickerDefaultModel);
      expect(model).toContain('opus-5 (quality)');
      // Choosing an agent takes its first model, so the choice is always a pin.
      expect(pickAgent(undefined, 'claude', 'opus-5')).toEqual({ agent: 'claude', model: 'opus-5' });
      expect(pinOf(pickAgent(undefined, 'claude', 'opus-5'))).toEqual({ agent: 'claude', model: 'opus-5' });
    });

    it('plan approval shows the forecast', () => {
      const plan = sampleDetail.plans[0]!.body;
      const key = plan.subtasks[0]!.key;
      const html = renderToString(
        <PlanApprovalScreen
          task={sampleDetail.task}
          plan={plan}
          version={1}
          onApprove={() => Promise.resolve()}
          onEdit={() => {}}
          forecast={[
            { key, complexity: 'high', tier: 'quality', model: 'opus-5-very-long-model-id', modelSource: 'plan' },
            { key: 'S9', complexity: 'low', tier: null },
          ]}
          t={t}
        />,
      );
      expect(html).toContain(t.forecastTitle);
      expect(html).toContain(`data-testid="${TESTIDS.forecastRow(key)}"`);
      expect(html).toContain('high');
      expect(html).toContain('quality');
      expect(html).toContain('opus-5-very-long-model-id');
      expect(html).toContain(t.forecastSourcePlan);
      expect(html).toContain(`data-testid="${TESTIDS.forecastRow('S9')}"`);
      expect(html).toContain(t.forecastNoModel);
      expect(html).toContain('[overflow-wrap:anywhere]');
      // An older core (no forecast): the screen shows none.
      const bare = renderToString(
        <PlanApprovalScreen
          task={sampleDetail.task}
          plan={plan}
          version={1}
          onApprove={() => Promise.resolve()}
          onEdit={() => {}}
          t={t}
        />,
      );
      expect(bare).not.toContain(t.forecastTitle);
    });

    it('agents screen lists models', () => {
      const now = Date.UTC(2026, 10, 21, 10, 0, 0);
      const html = renderToString(
        <AgentsScreen
          agents={[
            mkAgent('claude', ['planner'], { ready: true, authenticated: true }, [
              { id: 'opus-5', tier: 'quality', provider: 'anthropic', cooldownUntil: now + 3_600_000 },
              { id: 'haiku-5', tier: 'fast', provider: 'anthropic', cooldownUntil: now - 1 },
              { id: 'plain', provider: 'anthropic' },
            ]),
            mkAgent('codex', ['implementer'], { ready: true, authenticated: true }),
          ]}
          onRefresh={() => Promise.resolve()}
          now={now}
          t={t}
        />,
      );
      expect(html).toContain(`data-testid="${TESTIDS.agentModel('claude', 'opus-5')}"`);
      expect(html).toContain('quality');
      expect(html).toContain('fast');
      expect(html).toContain(`data-testid="${TESTIDS.agentModel('claude', 'plain')}"`);
      // Only a cooldown that has not ended is shown.
      expect(html).toContain(`data-testid="${TESTIDS.agentModelCooldown('claude', 'opus-5')}"`);
      expect(html).not.toContain(`data-testid="${TESTIDS.agentModelCooldown('claude', 'haiku-5')}"`);
      // An agent without models shows no list: the label appears once, for claude.
      expect(html.split(`${t.agentModelsLabel}:`).length - 1).toBe(1);
      expect(html).toContain('[overflow-wrap:anywhere]');
    });
  });

  describe('App shell (P2.19)', () => {
    const appStore = () => {
      const bridge = createMockBridge();
      return createOrchestraStore({ client: new WebUiRpcClient(bridge), bridge });
    };

    it('a failed Continue shows one notice, not two; a refusal that needs a decision comes back to the dialog', async () => {
      const sent: Array<{ method: string; params: unknown }> = [];
      const answer = (reply: (method: string) => unknown) => {
        const bridge = createMockBridge();
        bridge.onHostReceive((raw) => {
          const msg = raw as { method?: string; id?: string; params?: unknown };
          if (!msg.method) return;
          sent.push({ method: msg.method, params: msg.params });
          Promise.resolve().then(() => {
            try {
              bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, result: reply(msg.method!) });
            } catch (error) {
              bridge.simulateHostMessage({ jsonrpc: '2.0', id: msg.id, error });
            }
          });
        });
        return createOrchestraStore({ client: new WebUiRpcClient(bridge), bridge });
      };
      const failing = answer(() => {
        throw { code: -32000, message: 'task is not failed' };
      });
      expect(await tryContinue(failing, 't-1')).toBeUndefined();
      expect(failing.getState().notices.map((n) => n.text)).toEqual(['task is not failed']);

      const needy = answer(() => {
        throw { code: -32602, message: 'confirm_main_repo', data: { changedFiles: ['a.ts'] } };
      });
      expect(await tryContinue(needy, 't-1')).toEqual({
        ok: false,
        need: 'confirm_main_repo',
        changedFiles: ['a.ts'],
      });
      expect(needy.getState().notices).toEqual([]);

      const fine = answer(() => ({}));
      expect(await tryContinue(fine, 't-1')).toEqual({ ok: true });
      expect(fine.getState().notices).toEqual([]);

      // The confirmation goes to the core as `confirmMainRepo: true`, next to what the user chose before.
      sent.length = 0;
      await tryContinue(fine, 't-1', { confirmMainRepo: true, plannerAgent: 'claude' });
      expect(sent.find((m) => m.method === 'task.continue')?.params).toEqual({
        taskId: 't-1',
        confirmMainRepo: true,
        plannerAgent: 'claude',
      });
    });

    it('shows a failed action message literally, even with $& or $1 in it (M3)', () => {
      const text = 'bad ref $& and $1 and $$ and $`';
      const notice = { kind: 'action_failed' as const, text, at: 1, seq: -1 };
      expect(noticeText(notice, translations.en)).toBe(`Action failed: ${text}`);
      expect(noticeText(notice, translations.vi)).toBe(`Thao tác thất bại: ${text}`);
      expect(noticeText({ ...notice, kind: 'budget_warning' }, translations.en)).toBe(text);
    });

    it('the banner says the core keeps crashing, with its error, instead of a false "Connecting" (fix round 1)', () => {
      const html = renderToString(
        <ConnectionBanner coreCrash={{ error: 'closed 0 s after connecting (code 1006)' }} t={translations.en} onRetry={() => {}} />,
      );
      expect(html).toContain(translations.en.coreCrashing);
      expect(html).toContain('closed 0 s after connecting (code 1006)');
      expect(html).not.toContain(translations.en.coreConnecting);
      expect(html).not.toContain('animate-ping');
      expect(html).toContain(translations.en.retry);
      expect(html).toContain(`data-testid="${TESTIDS.connectionRetry}"`);

      const vi = renderToString(<ConnectionBanner coreCrash={{ error: 'x' }} t={translations.vi} onRetry={() => {}} />);
      expect(vi).toContain(translations.vi.coreCrashing);
      expect(vi).toContain(translations.vi.retry);
    });

    it('the banner still says Connecting while the core is only reconnecting', () => {
      const html = renderToString(<ConnectionBanner coreCrash={null} t={translations.vi} onRetry={() => {}} />);
      expect(html).toContain(translations.vi.coreConnecting);
      expect(html).not.toContain(translations.vi.coreCrashing);
    });

    it('create screen shows prefilled description in taskDescriptionInput test id (P3.5)', () => {
      // App reads the store with useStore, which renders the initial state on the server, so the screen is rendered
      // directly with what App passes it (state.taskPrefill.description); the store test covers host.prefillTask.
      const html = renderToString(
        <TaskCreateScreen
          onSubmit={() => Promise.resolve()}
          onCancel={() => {}}
          initialDescription={'Refactor <this> & that\n\nsrc/a.ts:12'}
          t={translations.en}
        />,
      );
      const textarea = new RegExp(
        `<textarea[^>]*data-testid="${TESTIDS.taskDescriptionInput}"[^>]*>([^<]*)</textarea>`,
      ).exec(html);
      expect(textarea?.[1]).toBe('Refactor &lt;this&gt; &amp; that\n\nsrc/a.ts:12');
      const title = new RegExp(`<input[^>]*data-testid="${TESTIDS.taskTitleInput}"[^>]*>`).exec(html)?.[0] ?? '';
      expect(title).toContain('value=""');
    });

    it('lets the header nav wrap in a narrow sidebar instead of scrolling sideways (M6)', () => {
      const html = renderToString(<App store={appStore()} />);
      const header = /<header class="([^"]*)"/.exec(html)?.[1] ?? '';
      expect(header.split(' ')).toEqual(expect.arrayContaining(['flex-wrap', 'min-w-0']));
      const nav = /<nav class="([^"]*)"/.exec(html)?.[1] ?? '';
      expect(nav.split(' ')).toEqual(expect.arrayContaining(['flex-wrap', 'min-w-0']));
      // The group holding the logo and the nav may shrink and wrap too.
      const group = /<header class="[^"]*"><div class="([^"]*)"/.exec(html)?.[1] ?? '';
      expect(group.split(' ')).toEqual(expect.arrayContaining(['flex-wrap', 'min-w-0']));
    });
  });

  describe('narrow sidebar overflow (renderToString cannot measure layout, so the classes are asserted)', () => {
    const longBranch = 'orchestra/01M7XVTZWJMZS341ARMC3QB5';
    const longPath = `packages/${'deeply-nested-directory-name/'.repeat(4)}file-with-a-long-name.ts`;
    /** Classes of the first element whose opening tag contains `marker` (a testid or a unique attribute text). */
    const classesOf = (html: string, marker: string): string[] => {
      const tag = new RegExp(`<[^>]*${marker.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}[^>]*>`).exec(html)?.[0] ?? '';
      return (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ');
    };
    /** Classes of the element whose text is exactly `text`. */
    const classesOfText = (html: string, text: string): string[] => {
      const escaped = text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      const tag = new RegExp(`<[a-z0-9]+[^>]*class="([^"]*)"[^>]*>${escaped}</`).exec(html);
      return (tag?.[1] ?? '').split(' ');
    };
    const shrinks = ['min-w-0', '[overflow-wrap:anywhere]'];
    const longBranchTask: TaskRecord = { ...sampleTask, integrationBranch: longBranch, title: longPath };

    it('board card: the branch row and the title shrink and break anywhere', () => {
      const html = renderToString(
        <TaskBoardScreen tasks={[longBranchTask]} activeTaskId="t-123" onSelectTask={() => {}} onNewTask={() => {}} t={t} />,
      );
      expect(classesOf(html, `data-testid="${TESTIDS.taskBranch}"`)).toEqual(expect.arrayContaining(shrinks));
      expect(classesOfText(html, longPath)).toEqual(expect.arrayContaining(shrinks));
      expect(html).not.toContain('break-words');
    });

    it('result review: long paths, titles, issue messages and suggestions break instead of widening the screen', () => {
      const detail: TaskDetail = {
        ...sampleDetail,
        task: { ...longBranchTask, title: 'Search' },
        reviews: [
          {
            id: 'rv-1',
            subtaskId: 's-1',
            runId: 'r-1',
            round: 1,
            verdict: 'request_changes',
            body: {
              verdict: 'request_changes',
              summary: longPath,
              issues: [
                { severity: 'major', path: longPath, line: 3, message: longPath, suggestion: longPath },
              ],
              acceptanceCheck: [],
            },
          },
        ],
      };
      const html = renderToString(
        <ResultReviewScreen
          detail={detail}
          diffs={[{ path: longPath, status: 'modified', leftRef: 'a', rightRef: 'b' }]}
          onDecide={() => Promise.resolve()}
          onOpenDiff={() => {}}
          onOpenFile={() => {}}
          t={t}
        />,
      );
      expect(classesOf(html, TESTIDS.resultFileRow(longPath))).toEqual(
        expect.arrayContaining(['min-w-0', 'flex-wrap']),
      );
      expect(classesOfText(html, longPath).filter((c) => shrinks.includes(c))).toEqual(shrinks);
      expect(classesOf(html, TESTIDS.subtaskRow('S1'))).toContain('min-w-0');
      expect(classesOf(html, TESTIDS.resultIssue('S1', 0))).toEqual(expect.arrayContaining(['min-w-0', 'flex-wrap']));
      // Message, suggestion and path inside an issue each break anywhere (the same long text is in all of them).
      const breaking = [...html.matchAll(new RegExp(`class="([^"]*)"[^>]*>${longPath.replace(/[./]/g, '\\$&')}[^<]*<`, 'g'))];
      expect(breaking.length).toBeGreaterThanOrEqual(5);
      for (const m of breaking) expect(m[1]!.split(' ')).toEqual(expect.arrayContaining(shrinks));
      expect(html).not.toContain('shrink-0');
    });

    it('plan approval: the subtask table scrolls sideways at its natural width instead of being clipped', () => {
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
      const wrap = classesOf(html, `data-testid="${TESTIDS.planTable}"`);
      expect(wrap).toEqual(expect.arrayContaining(['overflow-x-auto', 'rounded-lg', 'border']));
      expect(wrap).not.toContain('overflow-hidden');
      const table = /<table class="([^"]*)"/.exec(html)?.[1]?.split(' ') ?? [];
      expect(table).toEqual(expect.arrayContaining(['w-full', 'min-w-[40rem]']));
      const ths = [...html.matchAll(/<th class="([^"]*)"/g)].map((m) => m[1]!);
      expect(ths).toHaveLength(6);
      for (const th of ths) expect(th.split(' ')).toContain('whitespace-nowrap');
      // The overlap warning breaks long files too.
      const overlap = classesOfText(html, 'src/search.ts');
      expect(overlap).toEqual(expect.arrayContaining(shrinks));
    });

    it('agents: ids, versions and health details break anywhere', () => {
      const html = renderToString(
        <AgentsScreen
          agents={[
            {
              id: longPath,
              transport: 'acp',
              roles: ['planner'],
              version: longPath,
              health: { ready: false, installed: true, authenticated: false, detail: longPath },
            },
          ]}
          onRefresh={() => Promise.resolve()}
          t={t}
        />,
      );
      expect(classesOfText(html, longPath)).toEqual(expect.arrayContaining(shrinks));
      expect(classesOfText(html, `v<!-- -->${longPath}`)).toEqual(expect.arrayContaining(shrinks));
      expect(html).toContain('grid grid-cols-1');
      expect(html).not.toContain('break-words');
    });
  });

  it('ActivityLog, RunBlockView and ActivityLine are memo components (P5.8)', () => {
    for (const c of [ActivityLog, RunBlockView, ActivityLine])
      expect((c as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('a stable handler keeps its identity while it calls the latest function (P5.8)', () => {
    const calls: string[] = [];
    const ref = { current: (x: string) => void calls.push(`old:${x}`) };
    const stable = stableHandler(ref);
    stable('a');
    ref.current = (x: string) => void calls.push(`new:${x}`);
    stable('b');
    expect(calls).toEqual(['old:a', 'new:b']);
    expect(stableHandler(ref)).not.toBe(stable);
  });
});
