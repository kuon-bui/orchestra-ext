import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

// P4.4 against the real core: a task failed by `main_repo_modified` is continued (with the confirmation) and
// carries on from where it broke, without planning again and without losing what was already merged.
describe('continue scenario (core only)', () => {
  let h: CoreHarness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('a task failed by main_repo_modified continues to awaiting_user_review', async () => {
    // S2's implement run sleeps 8 s: longer than the harness's default idle and hard timeouts.
    h = await startCoreHarness({
      scenarioCase: 'continue',
      verify: ['node --test'],
      limits: { runHardTimeoutSec: 30, runIdleTimeoutSec: 20 },
    });
    const harness = h;
    const { taskId } = await harness.client.call('task.create', {
      title: 'continue',
      description: 'continue after main_repo_modified',
      mode: 'auto',
    });

    // S1 is merged while S2's implement run still sleeps (8 s): then the user edits a tracked file.
    const deadline = Date.now() + 60_000;
    for (;;) {
      const detail = await harness.client.call('task.get', { taskId });
      const s1 = detail.subtasks.find((s) => s.key === 'S1');
      const s2 = detail.subtasks.find((s) => s.key === 'S2');
      const s2Running = detail.runs.some(
        (r) => r.subtaskId === s2?.id && r.kind === 'implement' && r.state === 'running',
      );
      if (s1?.state === 'merged' && s2Running) break;
      if (Date.now() > deadline) {
        throw new Error(
          `S1 never merged while S2 ran; task is ${detail.task.state}, S1 is ${s1?.state}, S2 is ${s2?.state}`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    appendFileSync(path.join(harness.repo.path, 'README.md'), 'edited by the user\n');

    const failed = await harness.waitForTaskState(taskId, [
      'failed',
      'awaiting_user_review',
      'completed',
      'cancelled',
    ]);
    expect(failed.task).toMatchObject({
      state: 'failed',
      failedFrom: 'running',
      failedReason: 'main_repo_modified',
    });
    // What was merged before the failure stays merged; S2's run was the one cut short.
    const atFailure = new Map(failed.subtasks.map((s) => [s.key, s.state]));
    expect(atFailure.get('S1')).toBe('merged');
    expect(['failed', 'cancelled']).toContain(atFailure.get('S2'));
    harness.repo.git(['checkout', '--', 'README.md']);

    await harness.client.call('task.continue', { taskId, confirmMainRepo: true });
    const done = await harness.waitForTaskState(taskId, [
      'awaiting_user_review',
      'failed',
      'cancelled',
      'completed',
      'paused',
    ]);
    expect(done.task.state).toBe('awaiting_user_review');
    expect(done.subtasks.map((s) => [s.key, s.state]).sort()).toEqual([
      ['S1', 'merged'],
      ['S2', 'merged'],
    ]);

    const own = [
      ...new Map(harness.events.filter((e) => e.taskId === taskId).map((e) => [e.seq, e])).values(),
    ].sort((a, b) => a.seq - b.seq);
    const payload = (e: CoreEvent) => e.payload as Record<string, unknown>;
    const continued = own.find((e) => e.type === 'task.state_changed' && payload(e)['from'] === 'failed');
    expect(continued && payload(continued)).toMatchObject({ to: 'running', reason: 'user continue' });
    const planAfter = own.filter(
      (e) => e.seq > continued!.seq && e.type === 'run.started' && payload(e)['kind'] === 'plan',
    );
    expect(planAfter).toEqual([]);
    // Nothing that was merged ever left `merged`: S1, merged before the failure, stayed merged to the end.
    const s1Id = done.subtasks.find((s) => s.key === 'S1')!.id;
    const s1Changes = own.filter(
      (e) => e.type === 'subtask.state_changed' && payload(e)['subtaskId'] === s1Id,
    );
    expect(s1Changes.at(-1) && payload(s1Changes.at(-1)!)).toMatchObject({ to: 'merged' });
    expect(s1Changes.filter((e) => e.seq > continued!.seq)).toEqual([]);
    expect(own.filter((e) => e.type === 'subtask.state_changed' && payload(e)['from'] === 'merged')).toEqual(
      [],
    );
    expect(harness.repo.git(['rev-parse', '--verify', '--quiet', done.task.integrationBranch])).not.toBe('');
    const verify = own.filter((e) => e.type === 'integration.result' && payload(e)['scope'] === 'command');
    expect(verify.length).toBeGreaterThan(0);
    expect(verify.every((e) => payload(e)['ok'] === true)).toBe(true);
  }, 120_000);
});
