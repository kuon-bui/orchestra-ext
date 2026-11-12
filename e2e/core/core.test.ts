import { spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { killTree } from '@orchestra/core';
import { MOCK_AGENT_MAIN } from '@orchestra/mock-agent';
import { MAIN, startCoreHarness } from '../helpers/core-harness.ts';
import type { CoreHarness } from '../helpers/core-harness.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let h: CoreHarness | undefined;

afterEach(async () => {
  if (h) {
    await h.cleanup();
    h = undefined;
  }
});

describe('e2e/core', () => {
  it('1 happy path: plan → parallel implement → review → merge → verify → keep_branch', async () => {
    h = await startCoreHarness({
      scenarioCase: 'happy',
      verify: ['node --test'],
    });
    const mainHead = h.repo.git(['rev-parse', 'HEAD']);
    const detail = await h.createAndDrive({
      title: 'helpers',
      description: 'Add multiply/divide helpers and document them.',
    });
    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks.map((s) => s.key).sort()).toEqual(['S1', 'S2', 'S3']);
    expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);

    expect(h.repo.git(['rev-parse', 'HEAD'])).toBe(mainHead);
    const dirty = h.repo
      .git(['status', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l && !l.includes('.orchestra'));
    expect(dirty).toEqual([]);

    const branch = detail.task.integrationBranch;
    const commits = h.repo.git(['rev-list', '--count', `${mainHead}..${branch}`]).trim();
    expect(Number(commits)).toBeGreaterThanOrEqual(3);
    expect(h.repo.git(['cat-file', '-e', `${branch}:src/multiply.js`])).toBe('');
    expect(h.repo.git(['cat-file', '-e', `${branch}:src/divide.js`])).toBe('');
    expect(h.repo.git(['cat-file', '-e', `${branch}:docs/helpers.md`])).toBe('');

    // Assert verify commands executed and recorded
    const cmdResult = h.events.find(
      (e) => e.type === 'integration.result' && (e.payload as Record<string, unknown>)['scope'] === 'command',
    );
    expect(cmdResult).toBeDefined();
    expect((cmdResult?.payload as Record<string, unknown>)['ok']).toBe(true);
    const logPath = (cmdResult?.payload as Record<string, unknown>)['logPath'] as string;
    expect(typeof logPath).toBe('string');
    expect(existsSync(logPath)).toBe(true);
  });

  it('2 review request_changes → fix → approve', async () => {
    h = await startCoreHarness({ scenarioCase: 'review-fix' });
    const detail = await h.createAndDrive({ title: 'review-fix' });
    expect(detail.task.state).toBe('completed');
    expect(detail.reviews.length).toBeGreaterThanOrEqual(2);
    expect(detail.reviews.some((r) => r.verdict === 'request_changes')).toBe(true);
    expect(detail.reviews.some((r) => r.verdict === 'approve')).toBe(true);
    const tip = detail.task.integrationBranch;
    expect(h.repo.git(['show', `${tip}:src/note.txt`])).toContain('footer');
  });

  it('3 verify fails once → integrate_fix → pass', async () => {
    h = await startCoreHarness({
      scenarioCase: 'verify-fix',
      verify: ['node scripts/check-marker.mjs'],
    });
    const detail = await h.createAndDrive({ title: 'verify-fix' });
    expect(detail.task.state).toBe('completed');
    expect(detail.runs.some((r) => r.kind === 'integrate_fix')).toBe(true);
    const tip = detail.task.integrationBranch;
    expect(h.repo.git(['cat-file', '-e', `${tip}:src/marker.txt`])).toBe('');
  });

  it('4 merge conflict → fix → merged', async () => {
    h = await startCoreHarness({ scenarioCase: 'conflict' });
    const detail = await h.createAndDrive({ title: 'conflict' });
    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);
    const tip = detail.task.integrationBranch;
    const content = h.repo.git(['show', `${tip}:shared.txt`]);
    expect(content.length).toBeGreaterThan(0);
  });

  it('5 agent hang → timeout → reassigned', async () => {
    h = await startCoreHarness({
      scenarioCase: 'hang',
      limits: { runHardTimeoutSec: 3, runIdleTimeoutSec: 2 },
    });
    const detail = await h.createAndDrive({ title: 'hang' });
    expect(detail.task.state).toBe('completed');
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement');
    expect(implementRuns.some((r) => r.state === 'timed_out')).toBe(true);
    expect(implementRuns.some((r) => r.state === 'succeeded' && r.agentId === 'mock-codex')).toBe(true);
  });

  it('6 agent crash mid-run → retry', async () => {
    h = await startCoreHarness({
      scenarioCase: 'crash',
      statefulAgents: ['mock-codex'],
      implementers: ['mock-codex'],
    });
    const detail = await h.createAndDrive({ title: 'crash' });
    expect(detail.task.state).toBe('completed');
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement');
    expect(implementRuns.some((r) => r.state === 'failed')).toBe(true);
    expect(implementRuns.some((r) => r.state === 'succeeded')).toBe(true);
  });

  it('7 bad schema twice → subtask failed/blocked', async () => {
    h = await startCoreHarness({
      scenarioCase: 'bad-schema',
      statefulAgents: ['mock-codex'],
      implementers: ['mock-codex'],
    });
    const { taskId } = await h.client.call('task.create', {
      title: 'bad-schema',
      description: 'bad schema twice',
      mode: 'auto',
    });
    await h.client.subscribeEvents(taskId, 0);
    const deadline = Date.now() + 90_000;
    let detail = await h.client.call('task.get', { taskId });
    while (Date.now() < deadline) {
      detail = await h.client.call('task.get', { taskId });
      if (detail.subtasks.some((s) => s.state === 'failed' || s.state === 'blocked')) break;
      if (detail.task.state === 'failed' || detail.task.state === 'cancelled') break;
      if (detail.task.state === 'awaiting_user_review' || detail.task.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const badSub = detail.subtasks.find((s) => s.state === 'failed' || s.state === 'blocked');
    expect(badSub).toBeDefined();

    // Verify exactly 2 attempts were made before subtask failed due to schema
    const implementRuns = detail.runs.filter((r) => r.kind === 'implement' && r.subtaskId === badSub!.id);
    expect(implementRuns).toHaveLength(2);
  });

  it(
    '8 core restart mid-task → recovery completes',
    async () => {
      h = await startCoreHarness({
        scenarioCase: 'restart',
        idleTimeoutSec: 180,
        implementers: ['mock-codex'],
      });
      const { taskId } = await h.client.call('task.create', {
        title: 'restart',
        description: 'restart mid-task',
        mode: 'auto',
      });
      await h.client.subscribeEvents(taskId, 0);

      let activeRunId: string | undefined;
      for (let i = 0; i < 50; i++) {
        const d = await h.client.call('task.get', { taskId });
        const run = d.runs.find(
          (r) => r.kind === 'implement' && (r.state === 'running' || r.state === 'starting'),
        );
        if (run) {
          activeRunId = run.id;
          break;
        }
        if (d.task.state === 'awaiting_user_review' || d.task.state === 'completed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(activeRunId).toBeDefined();

      const { connectOrSpawn, killTree, readCoreLock, releaseCoreLock } = await import(
        '@orchestra/core'
      );
      const { MAIN } = await import('../helpers/core-harness.ts');

      const lock = readCoreLock(h.repo.path);
      expect(lock).toBeTruthy();
      await h.client.close();
      await killTree(lock!.pid);
      releaseCoreLock(h.repo.path);
      await new Promise((r) => setTimeout(r, 500));

      process.env.ORCHESTRA_HOME = h.home;
      h.client = await connectOrSpawn(h.repo.path, {
        clientName: 'e2e-core-restart',
        timeoutMs: 20_000,
        spawnCommand: {
          command: process.execPath,
          args: [MAIN, 'serve', '--repo', h.repo.path, '--idle-timeout-sec', '120'],
        },
      });
      h.client.onEvent((ev) => h!.events.push(ev));
      await h.client.subscribeEvents(taskId, 0);

      let detail = await h.waitForTaskState(
        taskId,
        ['awaiting_user_review', 'completed', 'failed', 'cancelled'],
        45_000,
      );
      if (detail.task.state === 'awaiting_user_review') {
        await h.client.call('review.decide', { taskId, decision: 'keep_branch' });
        detail = await h.waitForTaskState(taskId, ['completed', 'failed', 'cancelled'], 30_000);
      }
      expect(detail.task.state).toBe('completed');

      // Assert that the active run killed was marked failed with core_restart
      const killedRun = detail.runs.find((r) => r.id === activeRunId);
      expect(killedRun?.state).toBe('failed');
      expect(killedRun?.stopReason).toBe('core_restart');
    },
    90_000,
  );

  it('9 budget exceeded → paused → resume with higher budget → completes', async () => {
    h = await startCoreHarness({ scenarioCase: 'budget' });
    const { taskId } = await h.client.call('task.create', {
      title: 'budget',
      description: 'budget pause resume',
      mode: 'auto',
      budget: { maxUsd: 0.5 },
    });
    await h.client.subscribeEvents(taskId, 0);

    const paused = await h.waitForTaskState(taskId, ['paused', 'completed', 'failed']);
    expect(paused.task.state).toBe('paused');
    expect(h.events.some((e) => e.taskId === taskId && e.type === 'budget.exceeded')).toBe(true);

    await h.client.call('task.resume', { taskId, budget: { maxUsd: 5 } });
    let detail = await h.waitForTaskState(taskId, [
      'awaiting_user_review',
      'completed',
      'failed',
      'paused',
    ]);
    if (detail.task.state === 'awaiting_user_review') {
      await h.client.call('review.decide', { taskId, decision: 'keep_branch' });
      detail = await h.waitForTaskState(taskId, ['completed', 'failed', 'cancelled']);
    }
    expect(detail.task.state).toBe('completed');
  });

  it('10 G1 full lifecycle via CLI orchestra run: 2 parallel agents, review-fix, verify, keep_branch', async () => {
    h = await startCoreHarness({
      scenarioCase: 'review-fix',
      verify: ['node --test'],
      implementers: ['mock-claude', 'mock-codex'],
      orchestration: { maxParallelRuns: 2 },
      git: { keepBranches: false },
    });

    const mainHead = h.repo.git(['rev-parse', 'HEAD']);

    // Strip real agent bins from PATH so a config fallback cannot spend API quota.
    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const scrubbedPath = (process.env[pathKey] ?? '')
      .split(path.delimiter)
      .filter((p) => !/claude|codex/i.test(p))
      .join(path.delimiter);

    const child = spawn(
      process.execPath,
      [MAIN, 'run', 'Add note with footer', '--repo', h.repo.path, '--mode', 'auto', '--yes'],
      {
        env: { ...process.env, ORCHESTRA_HOME: h.home, [pathKey]: scrubbedPath },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));

    const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
    const stdout = Buffer.concat(out).toString('utf8');
    const stderr = Buffer.concat(err).toString('utf8');

    expect(exitCode, `stderr: ${stderr}\nstdout: ${stdout}`).toBe(0);
    expect(stdout).toMatch(/task completed/);

    const taskIdMatch = stdout.match(/^task ([A-Z0-9]+)$/m);
    expect(taskIdMatch, `no task id in stdout:\n${stdout}`).toBeTruthy();
    const taskId = taskIdMatch![1]!;

    const detail = await h.client.call('task.get', { taskId });
    expect(detail.task.state).toBe('completed');
    expect(detail.subtasks.map((s) => s.key).sort()).toEqual(['S1', 'S2']);
    expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);

    const agentsUsed = new Set(detail.runs.map((r) => r.agentId));
    expect(agentsUsed.has('mock-claude')).toBe(true);
    expect(agentsUsed.has('mock-codex')).toBe(true);
    expect(agentsUsed.has('mock-reviewer')).toBe(true);
    for (const id of agentsUsed) {
      expect(id.startsWith('mock-'), `non-mock agent used: ${id}`).toBe(true);
    }

    expect(detail.reviews.some((r) => r.verdict === 'request_changes')).toBe(true);
    expect(detail.reviews.some((r) => r.verdict === 'approve')).toBe(true);

    expect(
      h.events.some(
        (e) =>
          e.type === 'integration.result' &&
          (e.payload as { scope?: string }).scope === 'command',
      ),
    ).toBe(true);

    expect(h.repo.git(['rev-parse', 'HEAD'])).toBe(mainHead);
    const dirty = h.repo
      .git(['status', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l && !l.includes('.orchestra'));
    expect(dirty).toEqual([]);

    const expectedBranches = ['main', `orchestra/${taskId}`].sort();
    const deadline = Date.now() + 10_000;
    let branches: string[] = [];
    while (Date.now() < deadline) {
      branches = h.repo
        .git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      if (branches.join('\0') === expectedBranches.join('\0')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(branches).toEqual(expectedBranches);

    const intBranch = detail.task.integrationBranch;
    expect(intBranch).toBe(`orchestra/${taskId}`);
    expect(h.repo.git(['show', `${intBranch}:src/note.txt`])).toContain('footer');
    expect(h.repo.git(['show', `${intBranch}:src/other.txt`])).toContain('footer');

    const wtDir = path.join(h.repo.path, '.orchestra', 'worktrees');
    if (existsSync(wtDir)) {
      const wtDeadline = Date.now() + 10_000;
      let entries: string[] = ['pending'];
      while (Date.now() < wtDeadline) {
        entries = readdirSync(wtDir);
        if (entries.length === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(entries).toEqual([]);
    }
  });

  it('11 G1 full lifecycle via orchestra-mcp: 2 parallel agents, review-fix, verify, keep_branch', async () => {
    h = await startCoreHarness({
      scenarioCase: 'review-fix',
      verify: ['node --test'],
      implementers: ['mock-claude', 'mock-codex'],
      orchestration: { maxParallelRuns: 2 },
      git: { keepBranches: false },
    });

    const mainHead = h.repo.git(['rev-parse', 'HEAD']);

    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const scrubbedPath = (process.env[pathKey] ?? '')
      .split(path.delimiter)
      .filter((p) => !/claude|codex/i.test(p))
      .join(path.delimiter);

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    cleanEnv['ORCHESTRA_HOME'] = h.home;
    cleanEnv[pathKey] = scrubbedPath;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, 'mcp', '--repo', h.repo.path],
      env: cleanEnv,
      stderr: 'pipe',
    });

    const mcpClient = new Client({ name: 'test-mcp-g1-client', version: '1.0.0' }, { capabilities: {} });
    await mcpClient.connect(transport);

    try {
      const tools = await mcpClient.listTools();
      expect(tools.tools.length).toBe(12);

      // 1. Create task
      const createRes = await mcpClient.callTool({
        name: 'orchestra_create_task',
        arguments: {
          title: 'Add note with footer via MCP',
          description: 'Implement note with footer',
          mode: 'auto',
        },
      });
      expect(createRes.isError).toBeFalsy();
      const createText = (createRes.content as { type: string; text: string }[])[0]?.text ?? '';
      const taskIdMatch = createText.match(/task ([A-Z0-9]+)/i);
      expect(taskIdMatch).toBeTruthy();
      const taskId = taskIdMatch![1]!;

      // 2. Wait for task to reach awaiting_user_review
      await h.waitForTaskState(taskId, ['awaiting_user_review'], 60_000);

      // 3. Status and result inspection
      const statusRes = await mcpClient.callTool({
        name: 'orchestra_get_status',
        arguments: { taskId },
      });
      expect(statusRes.isError).toBeFalsy();
      const statusText = (statusRes.content as { type: string; text: string }[])[0]?.text ?? '';
      expect(statusText).toContain(taskId);

      const resultRes = await mcpClient.callTool({
        name: 'orchestra_get_result',
        arguments: { taskId },
      });
      expect(resultRes.isError).toBeFalsy();

      // 4. Decide keep_branch
      const decideRes = await mcpClient.callTool({
        name: 'orchestra_decide',
        arguments: {
          taskId,
          decision: 'keep_branch',
        },
      });
      expect(decideRes.isError).toBeFalsy();

      // 5. Wait for task completed
      const detail = await h.waitForTaskState(taskId, ['completed'], 20_000);
      expect(detail.task.state).toBe('completed');
      expect(detail.subtasks.map((s) => s.key).sort()).toEqual(['S1', 'S2']);
      expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);

      const agentsUsed = new Set(detail.runs.map((r) => r.agentId));
      expect(agentsUsed.has('mock-claude')).toBe(true);
      expect(agentsUsed.has('mock-codex')).toBe(true);
      expect(agentsUsed.has('mock-reviewer')).toBe(true);
      for (const id of agentsUsed) {
        expect(id.startsWith('mock-'), `non-mock agent used: ${id}`).toBe(true);
      }

      expect(detail.reviews.some((r) => r.verdict === 'request_changes')).toBe(true);
      expect(detail.reviews.some((r) => r.verdict === 'approve')).toBe(true);

      expect(h.repo.git(['rev-parse', 'HEAD'])).toBe(mainHead);
      const dirty = h.repo
        .git(['status', '--porcelain'])
        .split(/\r?\n/)
        .filter((l) => l && !l.includes('.orchestra'));
      expect(dirty).toEqual([]);

      const intBranch = detail.task.integrationBranch;
      expect(intBranch).toBe(`orchestra/${taskId}`);
      expect(h.repo.git(['show', `${intBranch}:src/note.txt`])).toContain('footer');
      expect(h.repo.git(['show', `${intBranch}:src/other.txt`])).toContain('footer');
    } finally {
      await mcpClient.close().catch(() => {});
      if (transport.pid) {
        await killTree(transport.pid).catch(() => {});
      }
    }
  });

  it('12 Codex sessionModes enforced on implementer (workspace-write) and reviewer (read-only) with permission_requests recorded', async () => {
    const codexSessionModes = {
      read_only: 'read-only',
      ask: 'workspace-write',
      allow_listed: 'workspace-write',
    };
    const scenarioAgent = (scenarioFile: string, roles: string[], sessionModes?: Record<string, string>) => ({
      transport: 'acp',
      command: process.execPath,
      args: [MOCK_AGENT_MAIN],
      env: { ORCHESTRA_MOCK_SCENARIO: scenarioFile },
      roles,
      maxConcurrent: 2,
      ...(sessionModes ? { sessionModes } : {}),
    });

    h = await startCoreHarness({
      scenarioCase: 'happy',
      limits: { runHardTimeoutSec: 30, runIdleTimeoutSec: 20 },
      roles: {
        planner: 'mock-claude',
        implementers: ['mock-codex'],
        reviewers: ['mock-reviewer'],
      },
      agents: (home) => {
        const plannerFile = path.join(home, 'planner.json');
        const implFile = path.join(home, 'codex-impl.json');
        const revFile = path.join(home, 'codex-rev.json');
        writeFileSync(
          plannerFile,
          JSON.stringify({
            prompts: [
              [
                {
                  result: {
                    summary: 'One subtask for mock-codex',
                    subtasks: [
                      {
                        key: 'S1',
                        title: 'Implement with wrapped npm test',
                        description: 'Run wrapped npm test and write src/codex.txt',
                        paths: ['src/codex.txt'],
                        acceptance: ['src/codex.txt exists'],
                        dependsOn: [],
                        preferredAgent: 'mock-codex',
                      },
                    ],
                  },
                },
              ],
            ],
          }),
        );
        const shellWrap =
          process.platform === 'win32'
            ? { command: 'powershell', args: ['-Command', 'npm test 2>&1'] }
            : { command: 'sh', args: ['-c', 'npm test 2>&1'] };
        writeFileSync(
          implFile,
          JSON.stringify({
            modes: ['read-only', 'workspace-write', 'agent'],
            defaultMode: 'agent',
            prompts: [
              [
                { terminal: shellWrap },
                { writeFile: { path: 'src/codex.txt', content: 'codex work\n', via: 'direct' } },
                {
                  result: {
                    status: 'done',
                    summary: 'codex done',
                    changedFiles: ['src/codex.txt'],
                    testsRun: ['npm test'],
                  },
                },
              ],
            ],
          }),
        );
        writeFileSync(
          revFile,
          JSON.stringify({
            modes: ['read-only', 'workspace-write', 'agent'],
            defaultMode: 'agent',
            prompts: [
              [
                {
                  writeFile: {
                    path: 'ORCHESTRA_RESULT.json',
                    content: '{"verdict":"approve","summary":"blocked write","issues":[],"acceptanceCheck":[]}',
                    via: 'acp',
                    onDeny: 'continue',
                  },
                },
                {
                  resultInText: {
                    verdict: 'approve',
                    summary: 'approved via text fallback',
                    issues: [],
                    acceptanceCheck: [{ criterion: 'src/codex.txt exists', met: true }],
                  },
                },
              ],
            ],
          }),
        );
        return {
          'mock-claude': scenarioAgent(plannerFile, ['planner']),
          'mock-codex': scenarioAgent(implFile, ['implementer'], codexSessionModes),
          'mock-reviewer': scenarioAgent(revFile, ['reviewer'], codexSessionModes),
        };
      },
    });

    const detail = await h.createAndDrive({ title: 'codex sessionModes permission e2e' });
    expect(detail.task.state).toBe('completed');

    const implRun = detail.runs.find((r) => r.kind === 'implement' && r.agentId === 'mock-codex');
    const revRun = detail.runs.find((r) => r.kind === 'review' && r.agentId === 'mock-reviewer');
    expect(implRun?.state).toBe('succeeded');
    expect(revRun?.state).toBe('succeeded');

    const setModeValues = async (runId: string): Promise<string[]> => {
      const transcript = await h!.client.call('transcript.get', { runId });
      return transcript.lines
        .map((line) => JSON.parse(line) as { data?: { kind?: string; line?: string } })
        .filter((r) => r.data?.kind === 'stderr' && typeof r.data.line === 'string')
        .flatMap((r) => {
          try {
            const parsed = JSON.parse(r.data!.line!) as {
              method?: string;
              params?: { configId?: string; value?: string };
            };
            if (parsed.method === 'session/set_config_option' && parsed.params?.configId === 'mode') {
              return parsed.params.value ? [parsed.params.value] : [];
            }
          } catch {
            // ignore non-JSON stderr lines
          }
          return [];
        });
    };

    expect(await setModeValues(implRun!.id)).toContain('workspace-write');
    expect(await setModeValues(revRun!.id)).toContain('read-only');

    const resolved = h.events.filter((e) => e.taskId === detail.task.id && e.type === 'permission.resolved');
    expect(
      resolved.some(
        (e) =>
          e.runId === implRun!.id &&
          (e.payload as { tool?: string; decision?: string }).tool === 'terminal' &&
          (e.payload as { decision?: string }).decision === 'allow_once',
      ),
    ).toBe(true);
    expect(
      resolved.some(
        (e) =>
          e.runId === revRun!.id &&
          (e.payload as { tool?: string; decision?: string }).tool === 'fs_write' &&
          (e.payload as { decision?: string }).decision === 'reject',
      ),
    ).toBe(true);

    const repoDir = readdirSync(path.join(h.home, 'repos'))[0]!;
    const db = new DatabaseSync(path.join(h.home, 'repos', repoDir, 'orchestra.db'), { readOnly: true });
    let rows: { agent_id: string; tool: string; decision: string | null; decided_by: string | null; detail_json: string }[];
    try {
      rows = db
        .prepare(
          `SELECT r.agent_id, p.tool, p.decision, p.decided_by, p.detail_json
           FROM permission_requests p
           JOIN runs r ON r.id = p.run_id
           WHERE r.task_id = ?`,
        )
        .all(detail.task.id) as {
        agent_id: string;
        tool: string;
        decision: string | null;
        decided_by: string | null;
        detail_json: string;
      }[];
    } finally {
      db.close();
    }

    const codexRow = rows.find((r) => r.agent_id === 'mock-codex' && r.tool === 'terminal');
    expect(codexRow).toMatchObject({ decision: 'allow_once', decided_by: 'policy' });
    expect(JSON.parse(codexRow!.detail_json)).toMatchObject({ reason: 'allow_list' });

    const reviewerRow = rows.find((r) => r.agent_id === 'mock-reviewer' && r.tool === 'fs_write');
    expect(reviewerRow).toMatchObject({ decision: 'reject', decided_by: 'policy' });
    expect(JSON.parse(reviewerRow!.detail_json)).toMatchObject({ reason: 'read_only' });
  });
});

