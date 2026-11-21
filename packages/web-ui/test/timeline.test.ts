import { describe, expect, it } from 'vitest';
import type { CoreEvent, RunRecord, SubtaskRecord, TaskDetail, TaskRecord } from '@orchestra/protocol';
import { buildTaskTimeline, reuseTimeline } from '../src/store/timeline.ts';

const task: TaskRecord = {
  id: 't-1',
  title: 'Add compareVersions',
  description: 'd',
  state: 'running',
  mode: 'auto',
  baseCommit: 'c0',
  integrationBranch: 'orchestra/t-1',
  createdAt: 1,
  updatedAt: 1,
};
const subtask = (id: string, key: string): SubtaskRecord => ({
  id,
  taskId: 't-1',
  planId: 'p-1',
  key,
  title: `${key} title`,
  spec: { description: '', paths: [], acceptance: [] },
  dependsOn: [],
  state: 'in_progress',
  reviewRound: 0,
});
const run = (id: string, kind: RunRecord['kind'], extra: Partial<RunRecord> = {}): RunRecord => ({
  id,
  taskId: 't-1',
  kind,
  agentId: 'claude',
  state: 'succeeded',
  ...extra,
});
const detailOf = (over: Partial<TaskDetail> = {}): TaskDetail => ({
  task,
  plans: [],
  subtasks: [subtask('s-1', 'S1'), subtask('s-2', 'S2')],
  runs: [],
  reviews: [],
  ...over,
});
let seq = 0;
const ev = (type: CoreEvent['type'], payload: unknown, runId?: string): CoreEvent => ({
  seq: ++seq,
  taskId: 't-1',
  ...(runId ? { runId } : {}),
  type,
  ts: 1_000 + seq,
  payload,
});
const out = (runId: string, payload: unknown) => ev('run.output', payload, runId);

describe('buildTaskTimeline', () => {
  it('groups outputs by run and subtask', () => {
    const detail = detailOf({
      runs: [
        run('r-impl', 'implement', { subtaskId: 's-1', startedAt: 10, costUsd: 0.1 }),
        run('r-rev', 'review', { subtaskId: 's-1', startedAt: 20 }),
      ],
    });
    const events = [
      out('r-impl', { kind: 'message', channel: 'answer', text: 'Adding ' }),
      out('r-impl', { kind: 'message', channel: 'answer', text: 'the check' }),
      out('r-impl', { kind: 'message', channel: 'thought', text: 'hmm' }),
      out('r-impl', { kind: 'usage', costUsd: 0.25, inputTokens: 100, outputTokens: 20 }),
      // A run the task.get snapshot did not have yet comes from its run.started.
      ev(
        'run.started',
        { kind: 'implement', agentId: '9router', subtaskId: 's-2', key: 'S2', model: 'm1' },
        'r-new',
      ),
      out('r-new', { kind: 'message', channel: 'answer', text: 'on S2' }),
      ev('permission.requested', { requestId: 'q-1', tool: 'terminal', detail: {}, options: [] }, 'r-new'),
      ev(
        'permission.resolved',
        {
          requestId: 'q-1',
          tool: 'terminal',
          decision: 'allow_once',
          decidedBy: 'user',
          clientName: 'VS Code',
        },
        'r-new',
      ),
      ev(
        'permission.resolved',
        { requestId: 'q-2', tool: 'write', decision: 'reject', decidedBy: 'policy' },
        'r-new',
      ),
      ev('run.model_changed', { from: 'm1', to: 'm2', reason: 'agent' }, 'r-new'),
      ev('run.ended', { state: 'failed', stopReason: 'error' }, 'r-new'),
      out('r-rev', { kind: 'message', channel: 'answer', text: 'looks good' }),
      ev(
        'review.completed',
        { reviewId: 'rv-1', subtaskId: 's-1', key: 'S1', round: 0, verdict: 'approve', issues: 0 },
        'r-rev',
      ),
    ];
    const tl = buildTaskTimeline(detail, events);

    expect(tl.planning).toEqual([]);
    expect(tl.integration.runs).toEqual([]);
    const [s1, s2] = tl.subtasks;
    expect(s1!.subtask.key).toBe('S1');
    expect(s1!.runs.map((b) => b.run.id)).toEqual(['r-impl', 'r-rev']);
    // Consecutive chunks of one channel are one message; usage is not an item but the run's cost.
    expect(
      s1!.runs[0]!.items.map((i) =>
        i.kind === 'answer' || i.kind === 'thought' ? [i.kind, i.text] : i.kind,
      ),
    ).toEqual([
      ['answer', 'Adding the check'],
      ['thought', 'hmm'],
    ]);
    expect(s1!.runs[0]!.run.costUsd).toBe(0.25);
    expect(s1!.runs[0]!.run.inputTokens).toBe(100);
    expect(s1!.review).toMatchObject({ id: 'rv-1', verdict: 'approve', round: 0, runId: 'r-rev' });

    expect(s2!.runs.map((b) => b.run.id)).toEqual(['r-new']);
    const live = s2!.runs[0]!;
    expect(live.run).toMatchObject({
      kind: 'implement',
      agentId: '9router',
      subtaskId: 's-2',
      model: 'm2',
      state: 'failed',
    });
    expect(live.items).toEqual([
      expect.objectContaining({ kind: 'answer', text: 'on S2' }),
      expect.objectContaining({
        kind: 'permission',
        requestId: 'q-1',
        tool: 'terminal',
        outcome: 'allowed',
        byClient: 'VS Code',
      }),
      expect.objectContaining({
        kind: 'permission',
        requestId: 'q-2',
        tool: 'write',
        outcome: 'rejected',
        byClient: 'policy',
      }),
      expect.objectContaining({ kind: 'model_changed', from: 'm1', to: 'm2', reason: 'agent' }),
    ]);
  });

  it('collapses tool updates to the latest status', () => {
    const detail = detailOf({ runs: [run('r-1', 'implement', { subtaskId: 's-1', state: 'running' })] });
    const events = [
      out('r-1', { kind: 'tool_call', id: 'tc-1', title: 'Edit', status: 'pending', paths: ['src/a.ts'] }),
      out('r-1', { kind: 'message', channel: 'answer', text: 'editing' }),
      out('r-1', { kind: 'tool_call', id: 'tc-1', title: 'Edit', status: 'running', paths: ['src/a.ts'] }),
      out('r-1', { kind: 'tool_call', id: 'tc-1', title: 'Edit', status: 'done', paths: ['src/a.ts'] }),
      out('r-1', { kind: 'tool_call', id: 'tc-2', title: 'npm test', status: 'failed' }),
    ];
    const items = buildTaskTimeline(detail, events).subtasks[0]!.runs[0]!.items;
    expect(items).toEqual([
      {
        seq: events[0]!.seq,
        ts: events[0]!.ts,
        kind: 'tool',
        title: 'Edit',
        status: 'done',
        paths: ['src/a.ts'],
      },
      expect.objectContaining({ kind: 'answer', text: 'editing' }),
      expect.objectContaining({ kind: 'tool', title: 'npm test', status: 'failed' }),
    ]);
  });

  it('plan and integrate_fix runs go to their own blocks', () => {
    const detail = detailOf({
      runs: [
        run('r-plan', 'plan', { startedAt: 1 }),
        run('r-impl', 'implement', { subtaskId: 's-1', startedAt: 2 }),
        run('r-fix', 'integrate_fix', { startedAt: 3, state: 'running' }),
      ],
    });
    const events = [
      out('r-plan', { kind: 'tool_call', id: 'a', title: 'Read', status: 'done', paths: ['src/version.ts'] }),
      ev('integration.result', {
        scope: 'command',
        ok: false,
        attempt: 1,
        command: 'npm test',
        exitCode: 1,
        logPath: '/l/verify-1.log',
      }),
      ev('integration.result', {
        scope: 'attempt',
        ok: false,
        attempt: 1,
        source: 'config',
        commands: ['npm test'],
        failed: 'npm test',
      }),
      out('r-fix', { kind: 'message', channel: 'answer', text: 'fixing' }),
    ];
    const tl = buildTaskTimeline(detail, events);
    expect(tl.planning.map((b) => b.run.id)).toEqual(['r-plan']);
    expect(tl.planning[0]!.items).toEqual([expect.objectContaining({ kind: 'tool', title: 'Read' })]);
    expect(tl.subtasks[0]!.runs.map((b) => b.run.id)).toEqual(['r-impl']);
    expect(tl.subtasks[1]!.runs).toEqual([]);
    expect(tl.integration.runs.map((b) => b.run.id)).toEqual(['r-fix']);
    expect(tl.integration.runs[0]!.items).toEqual([
      expect.objectContaining({ kind: 'answer', text: 'fixing' }),
    ]);
    // The latest attempt, with the log of the command that failed in it.
    expect(tl.integration.result).toMatchObject({
      scope: 'attempt',
      ok: false,
      attempt: 1,
      failed: 'npm test',
      logPath: '/l/verify-1.log',
      exitCode: 1,
    });

    const passed = buildTaskTimeline(detail, [
      ...events,
      ev('integration.result', {
        scope: 'command',
        ok: true,
        attempt: 2,
        command: 'npm test',
        exitCode: 0,
        logPath: '/l/2.log',
      }),
      ev('integration.result', {
        scope: 'attempt',
        ok: true,
        attempt: 2,
        source: 'config',
        commands: ['npm test'],
      }),
    ]);
    expect(passed.integration.result).toEqual({
      scope: 'attempt',
      ok: true,
      attempt: 2,
      source: 'config',
      commands: ['npm test'],
    });
  });

  it('legacy detail uses finalText', () => {
    const detail = detailOf({
      runs: [
        run('r-plan', 'plan', { finalText: 'planned', endedAt: 5 }),
        run('r-impl', 'implement', { subtaskId: 's-1', finalText: 'implemented' }),
        run('r-2', 'implement', { subtaskId: 's-2' }),
      ],
    });
    const tl = buildTaskTimeline(detail, []);
    expect(tl.planning[0]!.items).toEqual([{ seq: 0, ts: 5, kind: 'answer', text: 'planned' }]);
    expect(tl.subtasks[0]!.runs[0]!.items).toEqual([
      expect.objectContaining({ kind: 'answer', text: 'implemented' }),
    ]);
    expect(tl.subtasks[1]!.runs[0]!.items).toEqual([]);

    // On an older core the live events since the screen opened join the log; the final answers stay.
    const live = buildTaskTimeline(
      detail,
      [
        ev('task.state_changed', { from: 'running', to: 'integrating' }),
        out('r-2', { kind: 'tool_call', id: 'x', title: 'Edit', status: 'done' }),
      ],
      true,
    );
    expect(live.planning[0]!.items).toEqual([{ seq: 0, ts: 5, kind: 'answer', text: 'planned' }]);
    expect(live.subtasks[0]!.runs[0]!.items).toEqual([
      expect.objectContaining({ kind: 'answer', text: 'implemented' }),
    ]);
    expect(live.subtasks[1]!.runs[0]!.items).toEqual([
      expect.objectContaining({ kind: 'tool', title: 'Edit' }),
    ]);
    // A run that streamed its answer live does not get it twice.
    const streamed = buildTaskTimeline(
      detail,
      [out('r-impl', { kind: 'message', channel: 'answer', text: 'implemented' })],
      true,
    );
    expect(streamed.subtasks[0]!.runs[0]!.items.filter((i) => i.kind === 'answer')).toHaveLength(1);
  });

  it("keeps only the latest of a run's agent plans, where it was last sent", () => {
    const detail = detailOf({ runs: [run('r-1', 'implement', { subtaskId: 's-1', state: 'running' })] });
    const first = out('r-1', {
      kind: 'plan',
      entries: [
        { content: 'Read the parser', status: 'in_progress' },
        { content: 'Add strict mode', status: 'pending' },
      ],
    });
    const answer = out('r-1', { kind: 'message', channel: 'answer', text: 'reading' });
    const second = out('r-1', {
      kind: 'plan',
      entries: [
        { content: 'Read the parser', status: 'completed' },
        { content: 'Add strict mode', status: 'in_progress' },
      ],
    });
    const items = buildTaskTimeline(detail, [first, answer, second]).subtasks[0]!.runs[0]!.items;
    expect(items).toEqual([
      expect.objectContaining({ kind: 'answer', text: 'reading' }),
      {
        seq: second.seq,
        ts: second.ts,
        kind: 'agent_plan',
        entries: [
          { content: 'Read the parser', status: 'completed' },
          { content: 'Add strict mode', status: 'in_progress' },
        ],
      },
    ]);
  });
});

describe('reuseTimeline', () => {
  const detail = detailOf({
    runs: [
      run('r-a', 'implement', { subtaskId: 's-1', startedAt: 10, state: 'running' }),
      run('r-b', 'implement', { subtaskId: 's-2', startedAt: 20, state: 'running' }),
    ],
  });
  const base = [
    out('r-a', { kind: 'message', channel: 'answer', text: 'A says' }),
    out('r-a', { kind: 'tool_call', id: 'c1', title: 'read x', status: 'done' }),
    out('r-b', { kind: 'message', channel: 'answer', text: 'B says' }),
    out('r-b', { kind: 'tool_call', id: 'c2', title: 'edit y', status: 'running' }),
  ];

  it("a new event changes only its run's block", () => {
    const a = buildTaskTimeline(detail, base);
    const more = [...base, out('r-b', { kind: 'message', channel: 'thought', text: 'hmm' })];
    const b = reuseTimeline(a, buildTaskTimeline(detail, more));

    expect(b.subtasks[0]!.runs[0]).toBe(a.subtasks[0]!.runs[0]);
    expect(b.subtasks[0]).toBe(a.subtasks[0]);
    expect(b.subtasks[1]!.runs[0]).not.toBe(a.subtasks[1]!.runs[0]);
    expect(b.subtasks[1]!.runs[0]!.items).toHaveLength(3);
    expect(b.subtasks[1]!.runs[0]!.items[0]).toBe(a.subtasks[1]!.runs[0]!.items[0]);
    expect(b.subtasks[1]!.runs[0]!.items[1]).toBe(a.subtasks[1]!.runs[0]!.items[1]);
    expect(b.subtasks[1]!.runs[0]!.run).toBe(a.subtasks[1]!.runs[0]!.run);
    expect(b.subtasks[1]!.subtask).toBe(a.subtasks[1]!.subtask);
  });

  it('a streamed chunk changes only the last item of that block', () => {
    const a = buildTaskTimeline(detail, base);
    const more = [...base, out('r-b', { kind: 'tool_call', id: 'c2', title: 'edit y', status: 'done' })];
    const b = reuseTimeline(a, buildTaskTimeline(detail, more));
    expect(b.subtasks[1]!.runs[0]!.items[0]).toBe(a.subtasks[1]!.runs[0]!.items[0]);
    expect(b.subtasks[1]!.runs[0]!.items[1]).not.toBe(a.subtasks[1]!.runs[0]!.items[1]);
    expect(b.subtasks[1]!.runs[0]!.items[1]).toMatchObject({ status: 'done' });
  });

  it('the same inputs twice give the previous timeline itself', () => {
    const a = buildTaskTimeline(detail, base);
    expect(reuseTimeline(a, buildTaskTimeline(detail, base))).toBe(a);
  });

  it('keeps unchanged planning, integration and review objects, and works without a previous timeline', () => {
    const d = detailOf({
      runs: [run('r-p', 'plan', { startedAt: 1 }), run('r-i', 'integrate_fix', { startedAt: 2 })],
    });
    const evs = [
      out('r-p', { kind: 'message', channel: 'answer', text: 'plan' }),
      ev('integration.result', { scope: 'attempt', attempt: 1, ok: true }),
      ev(
        'review.completed',
        { reviewId: 'rv-1', subtaskId: 's-1', key: 'S1', round: 0, verdict: 'approve', issues: 0 },
        'r-p',
      ),
    ];
    const first = buildTaskTimeline(d, evs);
    expect(reuseTimeline(null, first)).toBe(first);
    const second = reuseTimeline(first, buildTaskTimeline(d, [...evs, out('r-i', { kind: 'message', channel: 'answer', text: 'fix' })]));
    expect(second.planning).toBe(first.planning);
    expect(second.subtasks[0]).toBe(first.subtasks[0]);
    expect(second.subtasks[0]!.review).toBe(first.subtasks[0]!.review);
    expect(second.integration.runs[0]).not.toBe(first.integration.runs[0]);
    expect(second.integration.result).toBe(first.integration.result);
  });

  it('a message that grows (same seq) is replaced while the earlier items keep their identity', () => {
    const first = out('r-a', { kind: 'tool_call', id: 'c1', title: 'read x', status: 'done' });
    const say = out('r-a', { kind: 'message', channel: 'answer', text: 'Hello' });
    const a = buildTaskTimeline(detail, [first, say]);
    const b = reuseTimeline(
      a,
      buildTaskTimeline(detail, [first, say, out('r-a', { kind: 'message', channel: 'answer', text: ' world' })]),
    );
    const [oldItems, newItems] = [a.subtasks[0]!.runs[0]!.items, b.subtasks[0]!.runs[0]!.items];
    expect(newItems).toHaveLength(2);
    expect(newItems[0]).toBe(oldItems[0]);
    expect(newItems[1]).not.toBe(oldItems[1]);
    expect(newItems[1]).toMatchObject({ kind: 'answer', text: 'Hello world', seq: say.seq });
    expect(b.subtasks[0]!.runs[0]).not.toBe(a.subtasks[0]!.runs[0]);
    expect(b.subtasks[1]).toBe(a.subtasks[1]);
  });
});
