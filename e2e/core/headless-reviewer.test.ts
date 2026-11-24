import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreEvent } from '@orchestra/protocol';
import { mockAgent, startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

const HEADLESS_REVIEWER = fileURLToPath(new URL('../fixtures/headless-reviewer.mjs', import.meta.url));
// The harness refuses any agent whose id does not start with `mock-` (real agent guard), so the fake headless
// CLI is called `mock-hrev`.
const REVIEWER = 'mock-hrev';

// P5.5 against the real core: a headless (non-ACP) CLI configured as the only reviewer. The fake CLI reads the
// prompt on stdin and answers with stream-json whose final answer ends with a review.v1 block.
describe('headless reviewer (core only)', () => {
  let h: CoreHarness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  async function start(mode: 'approve' | 'edit-approve' | 'fail'): Promise<CoreHarness> {
    return startCoreHarness({
      scenarioCase: 'headless-review',
      agents: (_home, caseRoot) => ({
        'mock-claude': mockAgent(path.join(caseRoot, 'mock-claude'), ['planner', 'implementer']),
        [REVIEWER]: {
          transport: 'headless',
          command: process.execPath,
          args: [HEADLESS_REVIEWER],
          output: 'stream-json',
          roles: ['reviewer'],
          env: { HEADLESS_REVIEW_MODE: mode },
        },
      }),
      roles: { planner: 'mock-claude', implementers: ['mock-claude'], reviewers: [REVIEWER] },
    });
  }

  const payload = (e: CoreEvent) => e.payload as Record<string, unknown>;

  /** Everything the core logged for this repo (one file per day, UTC). */
  function coreLog(harness: CoreHarness): string {
    const repos = path.join(harness.home, 'repos');
    return readdirSync(repos)
      .flatMap((hash) => {
        const dir = path.join(repos, hash, 'logs');
        return readdirSync(dir)
          .filter((name) => name.endsWith('.log'))
          .map((name) => readFileSync(path.join(dir, name), 'utf8'));
      })
      .join('\n');
  }

  it('a headless reviewer approves', async () => {
    h = await start('approve');
    const harness = h;
    const { taskId } = await harness.client.call('task.create', {
      title: 'headless review',
      description: 'review by a headless CLI',
      mode: 'auto',
    });
    const done = await harness.waitForTaskState(taskId, [
      'awaiting_user_review',
      'failed',
      'cancelled',
      'completed',
    ]);
    expect(done.task.state).toBe('awaiting_user_review');
    expect(done.subtasks.map((s) => [s.key, s.state])).toEqual([['S1', 'merged']]);

    const reviews = done.runs.filter((r) => r.kind === 'review');
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ agentId: REVIEWER, state: 'succeeded' });

    const completed = await harness.waitForEvent(taskId, 'review.completed');
    expect(payload(completed)).toMatchObject({ verdict: 'approve', reviewerAgent: REVIEWER });
  }, 120_000);

  it('a headless reviewer that exits non-zero fails its run with the exit code and the last stderr line', async () => {
    h = await start('fail');
    const harness = h;
    const { taskId } = await harness.client.call('task.create', {
      title: 'headless review fails',
      description: 'a headless reviewer that exits 1',
      mode: 'auto',
    });
    // The only reviewer failed, so nobody can review the subtask: it blocks (not silently approved or merged).
    const deadline = Date.now() + 90_000;
    let detail = await harness.client.call('task.get', { taskId });
    while (detail.subtasks[0]?.state !== 'blocked' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      detail = await harness.client.call('task.get', { taskId });
    }
    expect(detail.subtasks.map((s) => [s.key, s.state])).toEqual([['S1', 'blocked']]);
    const blocked = harness.events.filter(
      (e) => e.taskId === taskId && e.type === 'subtask.state_changed' && payload(e).to === 'blocked',
    );
    expect(blocked.map((e) => payload(e).reason)).toEqual(['no_reviewer']);
    expect(detail.runs.filter((r) => r.kind === 'review')).toMatchObject([
      { agentId: REVIEWER, state: 'failed' },
    ]);

    const ended = harness.events.filter(
      (e) => e.taskId === taskId && e.type === 'run.ended' && payload(e).state === 'failed',
    );
    expect(ended).toHaveLength(1);
    expect(payload(ended[0] as CoreEvent).error).toMatchObject({
      kind: 'crash',
      message: 'agent exited unexpectedly (exit code 1): error: quota exhausted for this key',
      detail: { exitCode: 1, stderrTail: ['warning: first line', 'error: quota exhausted for this key'] },
    });
    // No verdict was ever recorded.
    expect(harness.events.some((e) => e.taskId === taskId && e.type === 'review.completed')).toBe(false);
  }, 120_000);

  it('what a headless reviewer edits never reaches the branch', async () => {
    h = await start('edit-approve');
    const harness = h;
    const { taskId } = await harness.client.call('task.create', {
      title: 'headless review edits',
      description: 'a headless reviewer that writes into the worktree',
      mode: 'auto',
    });
    const done = await harness.waitForTaskState(taskId, [
      'awaiting_user_review',
      'failed',
      'cancelled',
      'completed',
    ]);
    expect(done.task.state).toBe('awaiting_user_review');
    expect(done.runs.filter((r) => r.kind === 'review')).toHaveLength(1);

    const branch = done.task.integrationBranch;
    expect(harness.repo.git(['show', `${branch}:src/note.txt`])).toBe('note');
    expect(harness.repo.git(['show', `${branch}:README.md`])).not.toContain('reviewer was here');
    expect(harness.repo.git(['ls-tree', '-r', '--name-only', branch]).split('\n')).not.toContain(
      'REVIEWER_NOTE.txt',
    );
    expect(coreLog(harness)).toContain('review: the reviewer changed the worktree');
  }, 120_000);
});
