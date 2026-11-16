import type { PlanRecord, ReportV1, ReviewV1, SubtaskRecord, TaskRecord } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { buildTaskFile, type BuildTaskFileInput } from './context-builder.ts';

const task: TaskRecord = {
  id: 'T1',
  title: 'Add a greeting module',
  description: 'Create src/greet.ts exporting greet(name).\nIt must be covered by tests.',
  state: 'running',
  mode: 'auto',
  baseCommit: 'a'.repeat(40),
  integrationBranch: 'orchestra/T1',
  createdAt: 1,
  updatedAt: 1,
};

const plan: PlanRecord = {
  id: 'P1',
  taskId: 'T1',
  version: 2,
  authorAgent: 'claude',
  status: 'approved',
  createdAt: 1,
  body: {
    summary: 'Three steps: module, tests, docs.',
    assumptions: ['Vitest is already configured'],
    subtasks: [
      {
        key: 'S1',
        title: 'Greeting module',
        description: 'Write greet().',
        paths: ['src/greet.ts'],
        acceptance: ['greet("a") returns "hello a"'],
        dependsOn: [],
        size: 'S',
      },
      {
        key: 'S2',
        title: 'Tests | edge cases',
        description: 'Cover greet().\nInclude empty names.',
        paths: ['src/greet.test.ts', 'test/'],
        acceptance: ['tests pass', 'empty name is rejected'],
        dependsOn: ['S1'],
      },
      {
        key: 'S3',
        title: 'Docs',
        description: 'Document greet().',
        paths: ['README.md'],
        acceptance: ['README mentions greet'],
        dependsOn: ['S1', 'S2'],
        size: 'M',
      },
    ],
    verify: ['pnpm test'],
  },
};

const subtask = (key: string): SubtaskRecord => {
  const s = plan.body.subtasks.find((x) => x.key === key)!;
  return {
    id: `sub-${key}`,
    taskId: 'T1',
    planId: 'P1',
    key,
    title: s.title,
    spec: { description: s.description, paths: s.paths, acceptance: s.acceptance },
    dependsOn: s.dependsOn,
    state: 'in_progress',
    reviewRound: 0,
  };
};

const s1Report: ReportV1 = {
  status: 'done',
  summary: 'Added greet() in src/greet.ts.',
  changedFiles: ['src/greet.ts'],
  openQuestions: ['Should greet() trim names?'],
};

const feedback: ReviewV1 = {
  verdict: 'request_changes',
  summary: 'Empty names are not handled.',
  issues: [
    {
      severity: 'major',
      path: 'src/greet.ts',
      line: 3,
      message: 'greet("") returns "hello ".',
      suggestion: 'Throw.',
    },
    { severity: 'nit', message: 'Missing trailing newline.' },
  ],
  acceptanceCheck: [
    { criterion: 'tests pass', met: true },
    { criterion: 'empty name is rejected', met: false, evidence: 'no test for ""' },
  ],
};

const base: BuildTaskFileInput = { task, plan, depSummaries: [], runKind: 'implement', round: 0 };
const s1Dependency = [{ key: 'S1', title: 'Greeting module', report: s1Report }];

describe('buildTaskFile', () => {
  it('implement run for the middle subtask of a 3-subtask plan', () => {
    const file = buildTaskFile({ ...base, subtask: subtask('S2'), depSummaries: s1Dependency });
    expect(file).toMatchSnapshot();
  });

  it('fix run carries the previous review and the round', () => {
    const file = buildTaskFile({
      ...base,
      runKind: 'fix',
      round: 1,
      subtask: subtask('S2'),
      reviewFeedback: feedback,
      depSummaries: s1Dependency,
    });
    expect(file).toMatchSnapshot();
  });

  it('review run is read-only and asks for review.v1', () => {
    const file = buildTaskFile({ ...base, runKind: 'review', subtask: subtask('S3') });
    expect(file).toMatchSnapshot();
  });

  it('shows the implementer report to a reviewer only', () => {
    const report: ReportV1 = { ...s1Report, testsRun: ['pnpm test'] };
    const review = buildTaskFile({
      ...base,
      runKind: 'review',
      subtask: subtask('S1'),
      implementerReport: report,
    });
    expect(review).toContain(`## Implementer's report (${report.status})`);
    expect(review).toContain(report.summary);
    expect(review).toContain('Tests run:\n- pnpm test');
    const implement = buildTaskFile({ ...base, subtask: subtask('S1'), implementerReport: report });
    expect(implement).not.toContain("Implementer's report");
  });

  it('plan run has no plan yet and no subtask in its front-matter', () => {
    const file = buildTaskFile({ task, depSummaries: [], runKind: 'plan', round: 0 });
    expect(file).toMatchSnapshot();
  });

  const availableModels: NonNullable<BuildTaskFileInput['availableModels']> = [
    {
      agentId: 'codex',
      roles: ['implementer', 'reviewer'],
      models: [
        { id: 'cx/gpt-6-luna', tier: 'quality', provider: 'openai' },
        { id: 'cx/gpt-6-mini', tier: 'fast', provider: 'openai' },
      ],
    },
    {
      agentId: 'agy',
      roles: ['reviewer'],
      models: [{ id: 'gemini/flash-3', tier: 'balanced', provider: 'google' }],
    },
  ];

  it('plan task file lists available models with tier and provider', () => {
    const file = buildTaskFile({ task, depSummaries: [], runKind: 'plan', round: 0, availableModels });
    expect(file).toContain('## Available models');
    expect(file).toContain('codex (implementer, reviewer)');
    expect(file).toContain('| `cx/gpt-6-luna` | quality | openai |');
    expect(file).toContain('| `gemini/flash-3` | balanced | google |');
    expect(file).toMatchSnapshot();
  });

  it('plan task file omits the models section when no agent has models to offer', () => {
    const none = [{ agentId: 'codex', roles: ['implementer' as const], models: [] }];
    for (const availableModels of [undefined, [], none]) {
      const file = buildTaskFile({ task, depSummaries: [], runKind: 'plan', round: 0, availableModels });
      expect(file).not.toContain('## Available models');
    }
  });

  it('implement task file has no models section', () => {
    const file = buildTaskFile({ ...base, subtask: subtask('S1'), availableModels });
    expect(file).not.toContain('## Available models');
  });

  it('integrate_fix run has the plan but no subtask', () => {
    const file = buildTaskFile({ ...base, runKind: 'integrate_fix', round: 2 });
    expect(file).toMatchSnapshot();
  });

  it('starts with machine-parseable front-matter', () => {
    const file = buildTaskFile({ ...base, runKind: 'fix', round: 3, subtask: subtask('S1') });
    expect(file.startsWith('---\nkind: fix\ntaskId: T1\nsubtaskKey: S1\nround: 3\n---\n')).toBe(true);
    const plain = buildTaskFile({ task, depSummaries: [], runKind: 'plan', round: 0 });
    expect(plain.startsWith('---\nkind: plan\ntaskId: T1\nround: 0\n---\n')).toBe(true);
  });

  it('shows the allowed paths and acceptance criteria of the subtask, but not for read-only runs', () => {
    const implement = buildTaskFile({ ...base, subtask: subtask('S2') });
    expect(implement).toContain('- `src/greet.test.ts`');
    expect(implement).toContain('- empty name is rejected');
    expect(implement).toContain('S2 (this subtask)');
    expect(implement).toContain('| Tests \\| edge cases |');
    const review = buildTaskFile({ ...base, runKind: 'review', subtask: subtask('S2') });
    expect(review).toContain('do not modify any file');
    expect(review).not.toContain('Edit only inside these paths');
  });

  it('states the edit area for runs without a subtask', () => {
    const plain = buildTaskFile({ task, depSummaries: [], runKind: 'plan', round: 0 });
    expect(plain).toContain('## Allowed edit area\n\nThis run is read-only: do not modify any file');
    const integrate = buildTaskFile({ ...base, runKind: 'integrate_fix' });
    expect(integrate).toContain('## Allowed edit area\n\nAny file needed to make the failing command pass');
  });

  it('inlines the schema that matches the run kind', () => {
    const plain = { task, depSummaries: [], round: 0 };
    expect(buildTaskFile({ ...plain, runKind: 'plan' })).toContain('"$id": "orchestra/plan.v1"');
    expect(buildTaskFile({ ...base, subtask: subtask('S1') })).toContain('"$id": "orchestra/report.v1"');
    expect(buildTaskFile({ ...base, runKind: 'review', subtask: subtask('S1') })).toContain(
      '"$id": "orchestra/review.v1"',
    );
  });

  it('asks read-only runs for the result in the final message and the others for the result file', () => {
    const plain = { task, depSummaries: [], round: 0 };
    for (const file of [
      buildTaskFile({ ...plain, runKind: 'plan' }),
      buildTaskFile({ ...base, runKind: 'review', subtask: subtask('S1') }),
    ]) {
      expect(file).toContain('End your final message with one JSON object in a ```json block');
      expect(file).toContain('do not try to write ORCHESTRA_RESULT.json');
      expect(file).not.toContain('Write ORCHESTRA_RESULT.json');
    }
    for (const file of [
      buildTaskFile({ ...base, subtask: subtask('S1') }),
      buildTaskFile({ ...base, runKind: 'fix', round: 1, subtask: subtask('S1') }),
      buildTaskFile({ ...base, runKind: 'integrate_fix' }),
    ]) {
      expect(file).toContain('Write ORCHESTRA_RESULT.json in the worktree root');
    }
  });

  it('refuses a subtask run without a subtask', () => {
    for (const runKind of ['implement', 'review', 'fix'] as const) {
      expect(() => buildTaskFile({ ...base, runKind })).toThrow('needs a subtask');
    }
  });
});
