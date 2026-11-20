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
    h = await startCoreHarness({ scenarioCase: 'continue', verify: ['node --test'] });
    const harness = h;
    const { taskId } = await harness.client.call('task.create', {
      title: 'continue',
      description: 'continue after main_repo_modified',
      mode: 'auto',
    });

    // S2's implement run sleeps 3 s before writing: the user edits a tracked file meanwhile.
    const deadline = Date.now() + 60_000;
    for (;;) {
      const detail = await harness.client.call('task.get', { taskId });
      const s2 = detail.subtasks.find((s) => s.key === 'S2');
      const running = detail.runs.some(
        (r) => r.subtaskId === s2?.id && r.kind === 'implement' && r.state === 'running',
      );
      if (running) break;
      if (Date.now() > deadline) throw new Error(`S2 implement never ran; task is ${detail.task.state}`);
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
    // Nothing that was merged ever left `merged`.
    expect(own.filter((e) => e.type === 'subtask.state_changed' && payload(e)['from'] === 'merged')).toEqual(
      [],
    );
    expect(harness.repo.git(['rev-parse', '--verify', '--quiet', done.task.integrationBranch])).not.toBe('');
    const verify = own.filter((e) => e.type === 'integration.result' && payload(e)['scope'] === 'command');
    expect(verify.length).toBeGreaterThan(0);
    expect(verify.every((e) => payload(e)['ok'] === true)).toBe(true);
  }, 120_000);
});
