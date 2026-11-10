import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAIN, SCENARIOS_ROOT, mockAgent, startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let h: CoreHarness | undefined;

afterEach(async () => {
  if (h) {
    await h.cleanup();
    h = undefined;
  }
});

function runCliCommand(
  args: string[],
  home: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const scrubbedPath = (process.env[pathKey] ?? '')
    .split(path.delimiter)
    .filter((p) => !/claude|codex/i.test(p))
    .join(path.delimiter);

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, ORCHESTRA_HOME: home, [pathKey]: scrubbedPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('close', (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    );
  });
}

describe('e2e/core/models', () => {
  it('1 per-kind pins via orchestra run --model', async () => {
    h = await startCoreHarness({
      scenarioCase: 'models',
      verify: ['node --test'],
    });

    const result = await runCliCommand(
      [
        'run',
        'Add note',
        '--repo',
        h.repo.path,
        '--mode',
        'auto',
        '--yes',
        '--model',
        'plan=mock-claude:a/quality-model',
        '--model',
        'implement=mock-codex:b/fast-model',
        '--model',
        'review=mock-reviewer:a/quality-model',
      ],
      h.home,
    );
    expect(result.code, `stderr=${result.stderr}\nstdout=${result.stdout}`).toBe(0);

    const taskList = await h.client.call('task.list', {});
    expect(taskList.items.length).toBeGreaterThanOrEqual(1);
    const taskId = taskList.items[0]!.id;
    const detail = await h.client.call('task.get', { taskId });

    expect(detail.task.state).toBe('completed');
    const runs = detail.runs;
    expect(runs.length).toBeGreaterThanOrEqual(3);

    const planRun = runs.find((r) => r.kind === 'plan')!;
    expect(planRun.model).toBe('a/quality-model');
    expect(planRun.modelSource).toBe('task');

    const implementRun = runs.find((r) => r.kind === 'implement')!;
    expect(implementRun.model).toBe('b/fast-model');
    expect(implementRun.modelSource).toBe('task');

    const reviewRun = runs.find((r) => r.kind === 'review')!;
    expect(reviewRun.model).toBe('a/quality-model');
    expect(reviewRun.modelSource).toBe('task');

    // run.started payloads agree:
    const startedEvents = h.events.filter((e) => e.taskId === taskId && e.type === 'run.started');
    for (const r of [planRun, implementRun, reviewRun]) {
      const ev = startedEvents.find((e) => e.runId === r.id);
      expect(ev).toBeDefined();
      expect((ev?.payload as { model?: string }).model).toBe(r.model);
      expect((ev?.payload as { modelSource?: string }).modelSource).toBe('task');
    }
  });

  it('2 one agent, two models', async () => {
    const nrScenario = path.join(SCENARIOS_ROOT, 'models', 'nr');
    h = await startCoreHarness({
      scenarioCase: 'models',
      agents: {
        nr: mockAgent(nrScenario, ['planner', 'implementer', 'reviewer'], undefined, {
          modelTiers: {
            'a/quality-model': { tier: 'quality' },
            'b/fast-model': { tier: 'fast' },
          },
        }),
      },
      roles: {
        planner: 'nr',
        implementers: ['nr'],
        reviewers: ['nr'],
      },
      orchestration: {
        requireDifferentReviewer: true,
      },
      verify: ['node --test'],
    });

    const detail = await h.createAndDrive({
      title: 'one agent two models',
      description: 'Run single agent with two models for low complexity',
    });

    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks[0]!.state).toBe('merged');

    const runs = detail.runs;
    const implementRun = runs.find((r) => r.kind === 'implement')!;
    expect(implementRun.agentId).toBe('nr');
    expect(implementRun.model).toBe('b/fast-model');
    expect(implementRun.modelSource).toBe('auto');

    const reviewRun = runs.find((r) => r.kind === 'review')!;
    expect(reviewRun.agentId).toBe('nr');
    expect(reviewRun.model).toBe('a/quality-model');
  });

  it('3 soft model rate-limited', async () => {
    h = await startCoreHarness({
      scenarioCase: 'models',
      statefulAgents: ['mock-codex'],
      agents: (home, root) => ({
        'mock-claude': mockAgent(path.join(root, 'mock-claude'), ['planner']),
        'mock-codex': mockAgent(
          path.join(root, 'rate-limited'),
          ['implementer'],
          path.join(home, 'state-mock-codex'),
          {
            modelTiers: {
              'b/fast-1': { tier: 'fast' },
              'b/fast-2': { tier: 'fast' },
            },
          },
        ),
        'mock-reviewer': mockAgent(path.join(root, 'mock-reviewer'), ['reviewer']),
      }),
      roles: {
        planner: 'mock-claude',
        implementers: ['mock-codex'],
        reviewers: ['mock-reviewer'],
      },
      verify: ['node --test'],
    });

    const detail = await h.createAndDrive({
      title: 'rate limit test',
      description: 'Soft model gets 429 then switches model',
    });

    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks[0]!.state).toBe('merged');

    const implementRuns = detail.runs.filter((r) => r.kind === 'implement');
    expect(implementRuns).toHaveLength(2);
    expect(implementRuns[0]!.state).toBe('failed');
    expect(implementRuns[0]!.modelRequested).toBe('b/fast-1');
    expect(implementRuns[1]!.state).toBe('succeeded');
    expect(implementRuns[1]!.modelRequested).toBe('b/fast-2');

    // fallbackFrom is set on the second run's started payload:
    const started = h.events.filter((e) => e.taskId === detail.task.id && e.type === 'run.started');
    const secondStart = started.find((e) => e.runId === implementRuns[1]!.id);
    expect((secondStart?.payload as { fallbackFrom?: string })?.fallbackFrom).toBe(implementRuns[0]!.id);
  });

  it('4 pinned model unavailable', async () => {
    const caseRoot = path.join(SCENARIOS_ROOT, 'models');
    h = await startCoreHarness({
      scenarioCase: 'models',
      agents: {
        'mock-claude': mockAgent(path.join(caseRoot, 'mock-claude'), ['planner']),
        'mock-codex': mockAgent(
          path.join(caseRoot, 'pinned-fail'),
          ['implementer'],
          undefined,
          {
            modelTiers: {
              'b/pinned-dead': { tier: 'fast' },
              'b/alive': { tier: 'fast' },
            },
          },
        ),
        'mock-reviewer': mockAgent(path.join(caseRoot, 'mock-reviewer'), ['reviewer']),
      },
      roles: {
        planner: 'mock-claude',
        implementers: ['mock-codex'],
        reviewers: ['mock-reviewer'],
      },
    });

    const { taskId } = await h.client.call('task.create', {
      title: 'pinned unavailable',
      description: 'Pinned model is rejected by agent',
      mode: 'auto',
      models: {
        implement: { agent: 'mock-codex', model: 'b/pinned-dead' },
      },
    });
    await h.client.subscribeEvents(taskId, 0);

    await h.waitForTaskState(taskId, ['running']);
    await h.waitForEvent(taskId, 'subtask.state_changed');

    // Wait until subtask state is blocked:
    let after = await h.client.call('task.get', { taskId });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && after.subtasks[0]?.state !== 'blocked') {
      await new Promise((r) => setTimeout(r, 100));
      after = await h.client.call('task.get', { taskId });
    }
    const subtask = after.subtasks[0]!;
    expect(subtask.state).toBe('blocked');

    const ev = h.events.find(
      (e) =>
        e.taskId === taskId &&
        e.type === 'subtask.state_changed' &&
        (e.payload as { to?: string })?.to === 'blocked',
    );
    expect((ev?.payload as { reason?: string })?.reason).toBe('model_unavailable');
  });

  it('5 allow_always never reaches the agent and no settings file is committed', async () => {
    const caseRoot = path.join(SCENARIOS_ROOT, 'models');
    h = await startCoreHarness({
      scenarioCase: 'models',
      agents: {
        'mock-claude': mockAgent(path.join(caseRoot, 'mock-claude'), ['planner']),
        'mock-codex': mockAgent(path.join(caseRoot, 'permission'), ['implementer']),
        'mock-reviewer': mockAgent(path.join(caseRoot, 'mock-reviewer'), ['reviewer']),
      },
      roles: {
        planner: 'mock-claude',
        implementers: ['mock-codex'],
        reviewers: ['mock-reviewer'],
      },
    });

    // When permission is requested, respond with allow_always:
    h.client.onEvent(async (ev) => {
      if (ev.type === 'permission.requested') {
        const payload = ev.payload as { requestId: string; options: { optionId: string; kind: string }[] };
        const allowAlwaysOpt = payload.options.find((o) => o.kind === 'allow_always');
        if (allowAlwaysOpt) {
          await h!.client.call('permission.respond', {
            requestId: payload.requestId,
            optionId: allowAlwaysOpt.optionId,
          });
        }
      }
    });

    const detail = await h.createAndDrive({
      title: 'permission test',
      description: 'Testing allow_always rewriting',
    });

    expect(detail.task.state).toBe('completed');
    const implementRun = detail.runs.find((r) => r.kind === 'implement')!;
    expect(implementRun.state).toBe('succeeded');

    // The mock logged the selected option, which was rewritten to allow_once:
    const transcript = await h.client.call('transcript.get', { runId: implementRun.id });
    const permissionLog = transcript.lines
      .map((l) => JSON.parse(l) as { data?: { kind?: string; line?: string } })
      .filter((r) => r.data?.kind === 'stderr')
      .map((r) => {
        try {
          return JSON.parse(r.data!.line!) as { step?: string; outcome?: { optionId?: string } };
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.step === 'permission');
    expect(permissionLog).toBeDefined();
    expect(permissionLog?.outcome?.optionId).toBe('allow_once_1');

    // git show --stat of subtask branch has no .claude/ path:
    const subtask = detail.subtasks[0]!;
    const stat = h.repo.git(['show', '--stat', subtask.headCommit ?? subtask.branch!]);
    expect(stat).not.toContain('.claude');
  });

  it('6 a pinned agent overrides the plan preferredAgent', async () => {
    const caseRoot = path.join(SCENARIOS_ROOT, 'models');
    h = await startCoreHarness({
      scenarioCase: 'models',
      agents: {
        'mock-claude': mockAgent(path.join(caseRoot, 'override-preferred'), ['planner', 'implementer']),
        'mock-codex': mockAgent(path.join(caseRoot, 'mock-codex'), ['implementer']),
        'mock-reviewer': mockAgent(path.join(caseRoot, 'mock-reviewer'), ['reviewer']),
      },
      roles: {
        planner: 'mock-claude',
        implementers: ['mock-claude', 'mock-codex'],
        reviewers: ['mock-reviewer'],
      },
      verify: ['node --test'],
    });

    const result = await runCliCommand(
      [
        'run',
        'Add note',
        '--repo',
        h.repo.path,
        '--mode',
        'auto',
        '--yes',
        '--model',
        'implement=mock-codex:b/fast-model',
      ],
      h.home,
    );
    expect(result.code, `stderr=${result.stderr}\nstdout=${result.stdout}`).toBe(0);

    const taskList = await h.client.call('task.list', {});
    expect(taskList.items.length).toBeGreaterThanOrEqual(1);
    const taskId = taskList.items[0]!.id;
    const detail = await h.client.call('task.get', { taskId });

    expect(detail.task.state).toBe('completed');
    const implementRun = detail.runs.find((r) => r.kind === 'implement')!;
    expect(implementRun.agentId).toBe('mock-codex');
    expect(implementRun.modelSource).toBe('task');
  });
});
