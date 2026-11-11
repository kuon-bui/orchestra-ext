import type { CoreEvent, PlanForecast, PlanV1, TaskDetail } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import {
  formatDecisionPrompt,
  renderCoreEvent,
  renderDiffStat,
  renderEvent,
  renderPlanTable,
  renderReviewSummary,
  singleLine,
} from './render.ts';

const event = (type: CoreEvent['type'], payload: unknown, taskId: string | null = 't'): CoreEvent => ({
  seq: 1,
  taskId,
  runId: 'r',
  type,
  ts: 0,
  payload,
});

describe('renderCoreEvent', () => {
  it('renders agent output as one-liners', () => {
    expect(renderCoreEvent(event('run.output', { kind: 'message', channel: 'answer', text: 'a\nb' }))).toBe(
      'agent: a b',
    );
    expect(renderCoreEvent(event('run.output', { kind: 'terminal', command: 'npm test', exitCode: 1 }))).toBe(
      'terminal $ npm test (exit 1)',
    );
    expect(
      renderCoreEvent(event('run.output', { kind: 'done', stopReason: 'end_turn', finalText: '' })),
    ).toBe('done: end_turn');
  });

  it('shows why a run ended badly', () => {
    expect(
      renderCoreEvent(
        event('run.ended', { state: 'timed_out', error: { kind: 'timeout', message: 'idle' } }),
      ),
    ).toBe('run ended: timed_out - timeout: idle');
  });

  it('renders task and subtask state changes', () => {
    expect(renderCoreEvent(event('task.state_changed', { from: 'draft', to: 'planning' }))).toBe(
      'task draft -> planning',
    );
    expect(
      renderCoreEvent(event('subtask.state_changed', { key: 'S1', from: 'ready', to: 'in_progress' })),
    ).toBe('subtask S1: ready -> in_progress');
  });

  it('renders run.started with model and source', () => {
    expect(
      renderCoreEvent(
        event('run.started', {
          kind: 'implement',
          key: 'S1',
          agentId: '9router',
          model: 'cx/gpt-6-luna',
          modelSource: 'task',
        }),
      ),
    ).toBe('run implement S1 · 9router · cx/gpt-6-luna (task)');
  });

  it('renders run.started with fallback switch', () => {
    expect(
      renderCoreEvent(
        event('run.started', {
          kind: 'implement',
          key: 'S1',
          agentId: '9router',
          model: 'ds/deepseek-v4-flash',
          modelSource: 'auto',
          fallbackFrom: '01ABC',
          oldModel: 'cx/gpt-6-luna',
        }),
      ),
    ).toBe('run implement S1 · 9router · ds/deepseek-v4-flash (auto) · switched from cx/gpt-6-luna');
  });

  it('renders run.started with oldModel null as switched from default', () => {
    expect(
      renderCoreEvent(
        event('run.started', {
          kind: 'implement',
          key: 'S1',
          agentId: '9router',
          model: 'ds/deepseek-v4-flash',
          modelSource: 'auto',
          fallbackFrom: '01ABC',
          oldModel: null,
        }),
      ),
    ).toBe('run implement S1 · 9router · ds/deepseek-v4-flash (auto) · switched from default');
  });

  it('renders run.started with only fallbackFrom as switched model', () => {
    expect(
      renderCoreEvent(
        event('run.started', {
          kind: 'implement',
          key: 'S1',
          agentId: '9router',
          model: 'ds/deepseek-v4-flash',
          modelSource: 'auto',
          fallbackFrom: '01ABC',
        }),
      ),
    ).toBe('run implement S1 · 9router · ds/deepseek-v4-flash (auto) · switched model');
  });

  it('renders run.model_changed', () => {
    expect(
      renderCoreEvent(
        event('run.model_changed', {
          kind: 'implement',
          key: 'S1',
          from: 'cx/gpt-6-luna',
          to: 'ds/deepseek-v4-flash',
          reason: 'agent',
        }),
      ),
    ).toBe('run implement S1 · model changed cx/gpt-6-luna → ds/deepseek-v4-flash (by agent)');
  });

  it('renders plan and permission events', () => {
    expect(renderCoreEvent(event('plan.proposed', { version: 1 }))).toBe('plan proposed v1');
    expect(
      renderCoreEvent(
        event('permission.requested', { requestId: 'p1', tool: 'terminal', detail: { command: 'ls' } }),
      ),
    ).toContain('permission requested: terminal');
  });

  it('skips unknown event types', () => {
    expect(renderCoreEvent(event('ui.reveal_requested', {}))).toBeUndefined();
  });
});

describe('renderEvent', () => {
  it('returns zero or one line', () => {
    expect(renderEvent(event('ui.reveal_requested', {}))).toEqual([]);
    expect(renderEvent(event('task.created', {}, 'abc'))).toEqual(['task created abc']);
  });
});

describe('renderPlanTable', () => {
  it('formats a plan as a compact table with complexity, tier, and model columns', () => {
    const plan: PlanV1 = {
      summary: 'Add greeting',
      subtasks: [
        {
          key: 'S1',
          title: 'Create greeting module',
          description: 'd',
          paths: ['src/a.txt'],
          acceptance: ['exists'],
          dependsOn: [],
        },
        {
          key: 'S2',
          title: 'Document it',
          description: 'd',
          paths: ['docs/a.md'],
          acceptance: ['exists'],
          dependsOn: ['S1'],
        },
      ],
      verify: ['node --version'],
    };
    expect(renderPlanTable(plan)).toEqual([
      'plan: Add greeting',
      'key  title                         complexity  tier      model                deps',
      'S1   Create greeting module        medium      —         —                    -',
      'S2   Document it                   medium      —         —                    S1',
      'verify: node --version',
    ]);
  });

  it('formats a plan with agent model tiers, preferred model, and task pins', () => {
    const plan: PlanV1 = {
      summary: 'Add greeting',
      subtasks: [
        {
          key: 'S1',
          title: 'Create greeting module',
          description: 'd',
          paths: ['src/a.txt'],
          acceptance: ['exists'],
          dependsOn: [],
          complexity: 'low',
        },
        {
          key: 'S2',
          title: 'Document it',
          description: 'd',
          paths: ['docs/a.md'],
          acceptance: ['exists'],
          dependsOn: ['S1'],
          complexity: 'high',
          preferredModel: 'cx/gpt-6-luna',
        },
      ],
      verify: ['node --version'],
    };
    const forecastWithAutoAndPlan: PlanForecast[] = [
      { key: 'S1', complexity: 'low', tier: 'fast', modelSource: 'auto' },
      { key: 'S2', complexity: 'high', tier: 'quality', model: 'cx/gpt-6-luna', modelSource: 'plan' },
    ];
    expect(renderPlanTable(plan, forecastWithAutoAndPlan)).toEqual([
      'plan: Add greeting',
      'key  title                         complexity  tier      model                deps',
      'S1   Create greeting module        low         fast      auto (fast)          -',
      'S2   Document it                   high        quality   cx/gpt-6-luna (plan) S1',
      'verify: node --version',
    ]);

    const forecastWithPins: PlanForecast[] = [
      { key: 'S1', complexity: 'low', tier: 'fast', model: 'ds/deepseek-v4-flash', modelSource: 'task' },
      { key: 'S2', complexity: 'high', tier: 'quality', model: 'ds/deepseek-v4-flash', modelSource: 'task' },
    ];
    expect(renderPlanTable(plan, forecastWithPins)).toEqual([
      'plan: Add greeting',
      'key  title                         complexity  tier      model                deps',
      'S1   Create greeting module        low         fast      ds/deepseek-v4-flash (task) -',
      'S2   Document it                   high        quality   ds/deepseek-v4-flash (task) S1',
      'verify: node --version',
    ]);
  });

  it('renders forecast model and tier columns', () => {
    const plan: PlanV1 = {
      summary: 'Add greeting',
      subtasks: [
        {
          key: 'S1',
          title: 'Subtask 1',
          description: 'd',
          paths: [],
          acceptance: [],
          dependsOn: [],
        },
      ],
    };
    const forecast: PlanForecast[] = [
      { key: 'S1', complexity: 'medium', tier: 'balanced', modelSource: 'auto' },
    ];
    const lines = renderPlanTable(plan, forecast);
    expect(lines.some((l) => l.includes('balanced') && l.includes('auto (balanced)'))).toBe(true);
  });

  it('renders default modelSource as default', () => {
    const plan: PlanV1 = {
      summary: 'Add greeting',
      subtasks: [
        {
          key: 'S1',
          title: 'Subtask 1',
          description: 'd',
          paths: [],
          acceptance: [],
          dependsOn: [],
        },
      ],
    };
    const forecast: PlanForecast[] = [
      { key: 'S1', complexity: 'medium', tier: null, modelSource: 'default' },
    ];
    expect(renderPlanTable(plan, forecast)[2]).toBe(
      'S1   Subtask 1                     medium      —         default              -',
    );
  });
});

describe('renderDiffStat / renderReviewSummary', () => {
  it('renders diff entries', () => {
    expect(
      renderDiffStat([
        { path: 'src/a.txt', status: 'added', leftRef: 'a', rightRef: 'b' },
        { path: 'docs/b.md', status: 'modified', leftRef: 'a', rightRef: 'b' },
      ]),
    ).toEqual(['diff: 2 file(s)', '  added     src/a.txt', '  modified  docs/b.md']);
  });

  it('renders review summary from task detail', () => {
    const detail = {
      task: {
        id: 't',
        title: 'T',
        description: 'D',
        state: 'awaiting_user_review',
        mode: 'auto',
        baseCommit: 'c',
        integrationBranch: 'orchestra/t',
        createdAt: 0,
        updatedAt: 0,
        integration: { verifyBlocked: 'untrusted_verify' },
      },
      plans: [],
      subtasks: [
        {
          id: 'st1',
          taskId: 't',
          planId: 'p',
          key: 'S1',
          title: 'One',
          spec: { description: 'd', paths: [], acceptance: [] },
          dependsOn: [],
          state: 'merged',
          reviewRound: 0,
        },
      ],
      runs: [],
      reviews: [
        {
          id: 'r1',
          subtaskId: 'st1',
          runId: 'run1',
          round: 1,
          verdict: 'approve',
          body: {
            verdict: 'approve',
            summary: 'Looks good',
            issues: [],
            acceptanceCheck: [],
          },
        },
      ],
    } satisfies TaskDetail;
    expect(renderReviewSummary(detail)).toEqual([
      'subtasks:',
      '  S1 [merged] One',
      'reviews:',
      '  S1 round 1: approve — Looks good',
      'integration: verify blocked (untrusted_verify)',
    ]);
  });
});

describe('formatDecisionPrompt', () => {
  it('defaults to keep_branch', () => {
    expect(formatDecisionPrompt()).toContain('default keep_branch');
  });
});

describe('singleLine', () => {
  it('strips terminal escape sequences and truncates', () => {
    expect(singleLine('x\u001b[31mred\u001b[0m')).not.toContain('\u001b');
    expect(singleLine('y'.repeat(500), 10)).toBe(`${'y'.repeat(10)}…`);
  });
});
