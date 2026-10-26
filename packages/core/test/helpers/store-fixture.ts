import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunKind } from '@orchestra/protocol';
import { openStore } from '../../src/store/index.ts';
import type { Store } from '../../src/store/index.ts';
import { createTranscriptWriter } from '../../src/store/transcript.ts';
import type { TranscriptWriter } from '../../src/store/transcript.ts';
import { newId } from '../../src/util/ids.ts';

export type StoreFixture = {
  store: Store;
  repoPath: string;
  /** An existing directory to use as an agent worktree (real path). */
  worktree: string;
  taskId: string;
  transcripts: (runId: string) => TranscriptWriter;
  /** Inserts a bare `running` run row (for tests that bypass RunManager). */
  insertRun(kind?: RunKind): string;
  cleanup(): void;
};

/** A temp ORCHESTRA_HOME + repo + opened store with one task row. Restores the environment on cleanup. */
export function createStoreFixture(): StoreFixture {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-run-')));
  const savedHome = process.env.ORCHESTRA_HOME;
  process.env.ORCHESTRA_HOME = path.join(tmp, 'home');
  const repoPath = path.join(tmp, 'repo');
  const worktree = path.join(tmp, 'worktree');
  mkdirSync(repoPath, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  const store = openStore(repoPath);
  const taskId = newId();
  store.tasks.insert({
    id: taskId,
    title: 't',
    description: 'd',
    state: 'running',
    mode: 'auto',
    baseCommit: 'abc123',
    integrationBranch: `orchestra/${taskId}`,
    createdAt: 1,
    updatedAt: 1,
  });
  return {
    store,
    repoPath,
    worktree,
    taskId,
    transcripts: (runId) => createTranscriptWriter(repoPath, runId),
    insertRun(kind = 'implement') {
      const id = newId();
      store.runs.insert({ id, taskId, kind, agentId: 'mock', state: 'running', startedAt: 1 });
      return id;
    },
    cleanup() {
      store.close();
      if (savedHome === undefined) delete process.env.ORCHESTRA_HOME;
      else process.env.ORCHESTRA_HOME = savedHome;
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
