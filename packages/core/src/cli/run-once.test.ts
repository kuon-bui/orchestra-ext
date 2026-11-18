import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { MOCK_AGENT_MAIN, scenarioPath } from '@orchestra/mock-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Test-only relative import: e2e depends on core, so core cannot depend on it as a package.
import { makeSampleRepo } from '../../../../e2e/helpers/make-sample-repo.ts';
import type { SampleRepo } from '../../../../e2e/helpers/make-sample-repo.ts';
import { CORE_VERSION } from '../index.ts';
import { openStore } from '../store/index.ts';
import { makeTempDir } from '../../test/helpers/mock-adapter.ts';
import type { TempDir } from '../../test/helpers/mock-adapter.ts';
import { runCli } from './cli.ts';
import type { CliIo } from './io.ts';

vi.setConfig({ testTimeout: 60_000 });

let repo: SampleRepo;
let home: TempDir;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  repo = makeSampleRepo();
  home = makeTempDir('orchestra-home-');
  setEnv('ORCHESTRA_HOME', home.path);
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  home.cleanup();
  repo.cleanup();
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  const sink = (into: string[]) => {
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => into.push(chunk.toString('utf8')));
    return stream;
  };
  const io: CliIo = { stdin, stdout: sink(out), stderr: sink(err) };
  return { io, stdout: () => out.join(''), stderr: () => err.join('') };
}

function summaryOf(stdout: string) {
  const last = stdout.trim().split('\n').at(-1)!;
  return JSON.parse(last) as {
    runId: string;
    state: string;
    commit: string | null;
    transcript: string;
    worktree: string;
    branch: string;
  };
}

describe('run-once', () => {
  it('runs the mock agent in a new worktree and commits its changes', async () => {
    setEnv('ORCHESTRA_MOCK_SCENARIO', scenarioPath('implement-ok'));
    const cap = capture();
    const code = await runCli(
      ['run-once', '--repo', repo.path, '--agent', 'mock', '--prompt', 'add a file'],
      cap.io,
    );
    expect(cap.stderr()).toBe('');
    expect(code).toBe(0);

    const summary = summaryOf(cap.stdout());
    expect(summary.state).toBe('succeeded');
    expect(summary.branch).toMatch(/^orchestra\/[0-9A-Z]{26}-R1$/);
    expect(summary.commit).toMatch(/^[0-9a-f]{40}$/);

    // The commit sits on the run's branch, in its own worktree; the main repo is untouched.
    expect(repo.git(['rev-parse', summary.branch])).toBe(summary.commit);
    expect(repo.git(['log', '-1', '--format=%s', summary.branch])).toBe('[orchestra] R1: run-once (mock)');
    expect(repo.git(['show', `${summary.branch}:src/mock-output.txt`])).toBe('hello from mock-agent');
    expect(repo.git(['rev-parse', 'HEAD'])).not.toBe(summary.commit);
    expect(repo.git(['status', '--porcelain'])).toBe('');
    expect(repo.git(['status', '--porcelain'], summary.worktree)).toBe('');

    const transcript = readFileSync(summary.transcript, 'utf8');
    expect(transcript).toContain('"kind":"prompt"');
    expect(transcript).toContain('"kind":"run_end"');

    const text = cap.stdout();
    expect(text).toContain('run implement · mock');
    expect(text).toContain('tool [done] Write src/mock-output.txt');
    expect(text).toContain('run ended: succeeded');
  });

  it('rejects permission requests when stdin is not a terminal, with an explicit agent command', async () => {
    setEnv('ORCHESTRA_MOCK_SCENARIO', scenarioPath('permission'));
    const cap = capture();
    const code = await runCli(
      [
        'run-once',
        '--repo',
        repo.path,
        '--agent',
        'scripted',
        '--prompt',
        'try to write',
        '--agent-command',
        process.execPath,
        '--agent-arg',
        MOCK_AGENT_MAIN,
      ],
      cap.io,
    );
    const text = cap.stdout();
    expect(text).toContain('permission requested:');
    expect(text).toContain('stdin is not a terminal: rejected');
    expect(text).toMatch(/permission .*: reject/);
    const summary = summaryOf(text);
    // The agent stopped after the refusal and wrote nothing, so there is nothing to commit.
    expect(summary.commit).toBeNull();
    expect(code).toBe(summary.state === 'succeeded' ? 0 : 1);
  });

  it('exits 1 without a commit when the agent crashes', async () => {
    setEnv('ORCHESTRA_MOCK_SCENARIO', scenarioPath('crash'));
    const cap = capture();
    const code = await runCli(['run-once', '--repo', repo.path, '--agent', 'mock', '--prompt', 'x'], cap.io);
    expect(code).toBe(1);
    const summary = summaryOf(cap.stdout());
    expect(summary.state).toBe('failed');
    expect(summary.commit).toBeNull();
  });

  it('exits 2 and prints usage for bad arguments', async () => {
    let cap = capture();
    expect(await runCli(['run-once', '--agent', 'mock'], cap.io)).toBe(2);
    expect(cap.stderr()).toContain('--repo is required');

    cap = capture();
    const unknown = ['run-once', '--repo', repo.path, '--agent', 'nope', '--prompt', 'x'];
    expect(await runCli(unknown, cap.io)).toBe(2);
    expect(cap.stderr()).toContain('unknown agent "nope"');

    cap = capture();
    const badMode = ['run-once', '--repo', repo.path, '--agent', 'mock', '--prompt', 'x', '--mode', 'full'];
    expect(await runCli(badMode, cap.io)).toBe(2);
    expect(cap.stderr()).toContain('--mode');
  });

  it('prints a failed summary with an error when the repository has no commits', async () => {
    const empty = makeTempDir('orchestra-empty-');
    try {
      mkdirSync(path.join(empty.path, 'repo'));
      const gitDir = path.join(empty.path, 'repo');
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: gitDir });
      const cap = capture();
      const code = await runCli(['run-once', '--repo', gitDir, '--agent', 'mock', '--prompt', 'x'], cap.io);
      expect(code).toBe(1);
      const summary = summaryOf(cap.stdout());
      expect(summary).toMatchObject({ runId: null, state: 'failed', commit: null, worktree: null });
      expect(summary).toHaveProperty('error');
    } finally {
      empty.cleanup();
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'reports a worktree path that is too long for git, marks the task failed and exits 1',
    async () => {
      // Home of 170 characters: the worktree path (home + 63) is over git's limit, the database path is not.
      setEnv('ORCHESTRA_HOME', path.join(home.path, 'h'.repeat(169 - home.path.length)));
      const cap = capture();
      const code = await runCli(
        ['run-once', '--repo', repo.path, '--agent', 'mock', '--prompt', 'x'],
        cap.io,
      );
      expect(code).toBe(1);
      const summary = summaryOf(cap.stdout());
      expect(summary).toMatchObject({ runId: null, state: 'failed', commit: null, worktree: null });
      expect((summary as { error?: string }).error).toContain('ORCHESTRA_HOME');
      expect(summary.branch).toMatch(/^orchestra\/[0-9A-Z]{26}-R1$/);

      const store = openStore(repo.path);
      try {
        expect(store.tasks.list().map((t) => t.state)).toEqual(['failed']);
      } finally {
        store.close();
      }
    },
  );

  it('exits 1 for a path that is not a repository', async () => {
    const cap = capture();
    const code = await runCli(['run-once', '--repo', home.path, '--agent', 'mock', '--prompt', 'x'], cap.io);
    expect(code).toBe(1);
    expect(cap.stderr()).toContain('orchestra run-once:');
  });

  it('keeps the hidden options out of the help text', async () => {
    const cap = capture();
    expect(await runCli(['run-once', '--help'], cap.io)).toBe(0);
    expect(cap.stdout()).not.toContain('agent-command');
    expect(cap.stdout()).not.toContain('mock');
  });
});

describe('router', () => {
  it('prints the version and rejects unknown commands', async () => {
    let cap = capture();
    expect(await runCli(['version'], cap.io)).toBe(0);
    expect(JSON.parse(cap.stdout())).toEqual({ core: CORE_VERSION, protocol: 1 });
    cap = capture();
    expect(await runCli(['frobnicate'], cap.io)).toBe(2);
    expect(cap.stderr()).toContain('unknown command');
  });
});
