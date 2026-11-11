import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent, TaskState } from '@orchestra/protocol';
import type { CliIo } from './io.ts';

type Listener = (ev: CoreEvent) => void;

function makeIo(): CliIo {
  return {
    stdin: Object.assign(new PassThrough(), { isTTY: false }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  };
}

function mockClient(opts: {
  createState?: TaskState;
  onDecide?: (decision: string) => void | Promise<void>;
  decideFails?: boolean;
}) {
  const listeners = new Set<Listener>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  let state: TaskState = opts.createState ?? 'running';
  const calls: { method: string; params: unknown }[] = [];

  const client = {
    onEvent(fn: Listener) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onClose(fn: (code: number, reason: string) => void) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    async subscribeEvents() {
      return 'sub-1';
    },
    async call(method: string, params: unknown) {
      calls.push({ method, params });
      if (method === 'task.create') return { taskId: 'task-1' };
      if (method === 'task.get') {
        return {
          task: { id: 'task-1', state },
          plans: [],
          subtasks: [],
          reviews: [],
        };
      }
      if (method === 'diff.list') return [];
      if (method === 'review.decide') {
        if (opts.decideFails) throw new Error('decide boom');
        const decision = (params as { decision: string }).decision;
        await opts.onDecide?.(decision);
        if (decision === 'request_changes') state = 'running';
        else if (decision === 'keep_branch' || decision === 'merge') state = 'completed';
        else if (decision === 'reject') state = 'failed';
        return {};
      }
      return {};
    },
    async close() {},
    emit(ev: CoreEvent) {
      for (const l of listeners) l(ev);
    },
    emitClose(code: number, reason: string) {
      for (const l of closeListeners) l(code, reason);
    },
    setState(next: TaskState) {
      state = next;
    },
    getCalls: () => calls,
  };
  return client;
}

const connectOrSpawn = vi.fn();
vi.mock('../rpc/client.ts', () => ({
  connectOrSpawn: (...args: unknown[]) => connectOrSpawn(...args),
}));

const { runRun, approvePlanFlow, decideReviewFlow } = await import('./run.ts');

afterEach(() => {
  connectOrSpawn.mockReset();
});

describe('runRun review flow', () => {
  it('re-prompts on second awaiting_user_review after request_changes', async () => {
    const decisions: string[] = [];
    const client = mockClient({
      createState: 'awaiting_user_review',
      onDecide: (d) => {
        decisions.push(d);
      },
    });
    connectOrSpawn.mockResolvedValue(client);

    // --yes → keep_branch by default; first decide we override via side-effecting mock:
    // Force first decide to request_changes, second to keep_branch.
    let decideN = 0;
    const origCall = client.call.bind(client);
    client.call = async (method: string, params: unknown) => {
      if (method === 'review.decide') {
        decideN += 1;
        const forced = decideN === 1 ? 'request_changes' : 'keep_branch';
        return origCall(method, { ...(params as object), decision: forced });
      }
      return origCall(method, params);
    };

    const runPromise = runRun(['desc', '--yes', '--repo', process.cwd()], makeIo());

    // Allow create + first decide; then simulate return to review.
    await vi.waitFor(() => expect(decisions).toEqual(['request_changes']));
    client.setState('awaiting_user_review');
    client.emit({
      type: 'task.state_changed',
      taskId: 'task-1',
      seq: 2,
      ts: Date.now(),
      payload: { to: 'awaiting_user_review', from: 'running' },
    } as CoreEvent);

    await vi.waitFor(() => expect(decisions).toEqual(['request_changes', 'keep_branch']));
    client.emit({
      type: 'task.state_changed',
      taskId: 'task-1',
      seq: 3,
      ts: Date.now(),
      payload: { to: 'completed', from: 'awaiting_user_review' },
    } as CoreEvent);

    await expect(runPromise).resolves.toBe(0);
  });

  it('settles exit 1 when review.decide fails', async () => {
    const client = mockClient({
      createState: 'awaiting_user_review',
      decideFails: true,
    });
    connectOrSpawn.mockResolvedValue(client);

    const code = await runRun(['desc', '--yes', '--repo', process.cwd()], makeIo());
    expect(code).toBe(1);
  });

  it('prompts for feedback when request_changes is selected and sends feedback in review.decide', async () => {
    let capturedParams: unknown;
    const client = mockClient({
      createState: 'awaiting_user_review',
      onDecide: () => {},
    });
    const origCall = client.call.bind(client);
    client.call = async (method: string, params: unknown) => {
      if (method === 'review.decide') {
        capturedParams = params;
      }
      return origCall(method, params);
    };
    connectOrSpawn.mockResolvedValue(client);

    const io = makeIo();
    (io.stdin as { isTTY?: boolean }).isTTY = true;
    const stderrChunks: string[] = [];
    io.stderr.on('data', (d) => stderrChunks.push(String(d)));

    const runPromise = runRun(['desc', '--repo', process.cwd()], io);

    // Provide 'request_changes' followed by feedback line
    const stdin = io.stdin as PassThrough;
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('request_changes\n');
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('please improve types\n');

    await vi.waitFor(() => expect(capturedParams).toBeDefined());
    expect(capturedParams).toMatchObject({
      taskId: 'task-1',
      decision: 'request_changes',
      feedback: 'please improve types',
    });

    client.emit({
      type: 'task.state_changed',
      taskId: 'task-1',
      seq: 2,
      ts: Date.now(),
      payload: { to: 'completed', from: 'running' },
    } as CoreEvent);

    await runPromise;
  });

  it('re-prompts when invalid decision option is entered', async () => {
    let capturedParams: unknown;
    const client = mockClient({
      createState: 'awaiting_user_review',
      onDecide: () => {},
    });
    const origCall = client.call.bind(client);
    client.call = async (method: string, params: unknown) => {
      if (method === 'review.decide') {
        capturedParams = params;
      }
      return origCall(method, params);
    };
    connectOrSpawn.mockResolvedValue(client);

    const io = makeIo();
    (io.stdin as { isTTY?: boolean }).isTTY = true;
    const stderrChunks: string[] = [];
    io.stderr.on('data', (d) => stderrChunks.push(String(d)));

    const runPromise = runRun(['desc', '--repo', process.cwd()], io);

    // Provide invalid choice first, then valid keep_branch
    const stdin = io.stdin as PassThrough;
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('typo_choice\n');
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('keep_branch\n');

    await vi.waitFor(() => expect(capturedParams).toBeDefined());
    expect(capturedParams).toMatchObject({
      taskId: 'task-1',
      decision: 'keep_branch',
    });
    expect(stderrChunks.join('')).toContain("invalid choice 'typo_choice'");

    client.emit({
      type: 'task.state_changed',
      taskId: 'task-1',
      seq: 2,
      ts: Date.now(),
      payload: { to: 'completed', from: 'awaiting_user_review' },
    } as CoreEvent);

    await runPromise;
  });

  it('settles exit 1 when core connection closes unexpectedly during run', async () => {
    const client = mockClient({ createState: 'running' });
    connectOrSpawn.mockResolvedValue(client);

    const io = makeIo();
    const runPromise = runRun(['desc', '--yes', '--repo', process.cwd()], io);

    await new Promise((r) => setTimeout(r, 20));
    client.emitClose(1006, 'abnormal closure');

    const code = await runPromise;
    expect(code).toBe(1);
  });

  it('fails fast on non-TTY in step mode before task.create', async () => {
    const client = mockClient({});
    connectOrSpawn.mockResolvedValue(client);

    const io = makeIo();
    const stderrChunks: string[] = [];
    io.stderr.on('data', (d) => stderrChunks.push(String(d)));

    const code = await runRun(['desc', '--repo', process.cwd(), '--mode', 'step'], io);
    expect(code).toBe(2);
    expect(stderrChunks.join('')).toContain('stdin is not a terminal; cannot prompt for plan approval');
    expect(client.getCalls().some((c) => c.method === 'task.create')).toBe(false);
  });

  it('approvePlanFlow exits immediately without approving when aborted', async () => {
    const client = mockClient({ createState: 'awaiting_plan_approval' });
    const io = makeIo();
    (io.stdin as { isTTY?: boolean }).isTTY = true;
    const controller = new AbortController();
    controller.abort();

    await approvePlanFlow(
      client as unknown as Parameters<typeof approvePlanFlow>[0],
      'task-1',
      io,
      false,
      'step',
      controller.signal,
    );
    expect(client.getCalls().some((c) => c.method === 'plan.approve')).toBe(false);
  });

  it('prints a plan forecast error to stderr and still asks for approval', async () => {
    const client = {
      async call(method: string) {
        if (method === 'task.get') {
          return {
            task: { id: 'task-1', state: 'awaiting_plan_approval' },
            plans: [
              {
                id: 'plan-1',
                taskId: 'task-1',
                version: 1,
                authorAgent: 'claude',
                status: 'proposed',
                createdAt: 0,
                body: {
                  summary: 'Plan summary',
                  subtasks: [
                    {
                      key: 'S1',
                      title: 'Do S1',
                      description: 'Desc',
                      paths: ['src/a.ts'],
                      acceptance: ['ok'],
                      dependsOn: [],
                    },
                  ],
                },
              },
            ],
            subtasks: [],
            reviews: [],
          };
        }
        if (method === 'plan.forecast') {
          throw new Error('boom');
        }
        return {};
      },
    } as unknown as Parameters<typeof approvePlanFlow>[0];

    const io = makeIo();
    (io.stdin as { isTTY?: boolean }).isTTY = true;
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    io.stdout.on('data', (d) => stdoutChunks.push(String(d)));
    io.stderr.on('data', (d) => stderrChunks.push(String(d)));

    const flowPromise = approvePlanFlow(client, 'task-1', io, false, 'step');

    await vi.waitFor(() => expect(stdoutChunks.join('')).toContain('approve plan?'));
    (io.stdin as PassThrough).write('n\n');
    await flowPromise;

    expect(stderrChunks.join('')).toContain('orchestra run: plan forecast unavailable: boom');
    expect(stdoutChunks.join('')).toContain('approve plan?');
  });

  it('decideReviewFlow exits immediately without deciding when aborted', async () => {
    const client = mockClient({ createState: 'awaiting_user_review' });
    const io = makeIo();
    (io.stdin as { isTTY?: boolean }).isTTY = true;
    const controller = new AbortController();
    controller.abort();

    await decideReviewFlow(
      client as unknown as Parameters<typeof decideReviewFlow>[0],
      'task-1',
      io,
      false,
      controller.signal,
    );
    expect(client.getCalls().some((c) => c.method === 'review.decide')).toBe(false);
  });
});
