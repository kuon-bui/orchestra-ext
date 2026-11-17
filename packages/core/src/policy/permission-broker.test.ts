import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import type { CoreEvent } from '@orchestra/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStoreFixture } from '../../test/helpers/store-fixture.ts';
import type { StoreFixture } from '../../test/helpers/store-fixture.ts';
import type { PermissionRequest } from '../agents/types.ts';
import { createEventPublisher } from '../store/event-publisher.ts';
import { createEventBus } from '../util/event-bus.ts';
import { createTestLogger } from '../util/log.ts';
import { systemClock } from '../util/clock.ts';
import { createPermissionBroker, decide, explain, isNetworkCommand, permissionModeOf } from './permission-broker.ts';
import type { Asker, DecideInput } from './permission-broker.ts';
import { newId } from '../util/ids.ts';

let fx: StoreFixture;

beforeEach(() => {
  fx = createStoreFixture();
});
afterEach(() => fx.cleanup());

const input = (over: Partial<DecideInput>): DecideInput => ({
  runMode: 'ask',
  tool: 'other',
  worktree: fx.worktree,
  ...over,
});

describe('decide', () => {
  it('allows reads and writes inside the worktree in ask mode', () => {
    const file = path.join(fx.worktree, 'src', 'a.ts');
    expect(decide(input({ tool: 'fs_read', paths: [file] }))).toBe('allow');
    expect(decide(input({ tool: 'fs_write', paths: [file] }))).toBe('allow');
  });

  it('read_only allows reads but denies writes and commands', () => {
    const file = path.join(fx.worktree, 'a.ts');
    expect(decide(input({ runMode: 'read_only', tool: 'fs_read', paths: [file] }))).toBe('allow');
    expect(decide(input({ runMode: 'read_only', tool: 'fs_write', paths: [file] }))).toBe('deny');
    expect(decide(input({ runMode: 'read_only', tool: 'terminal', command: 'npm test' }))).toBe('deny');
    expect(decide(input({ runMode: 'read_only', tool: 'other' }))).toBe('deny');
  });

  it('denies any path outside the worktree, relative escapes included', () => {
    const outside = path.join(path.dirname(fx.worktree), 'elsewhere', 'x.txt');
    expect(explain(input({ tool: 'fs_read', paths: [outside] }))).toEqual({
      verdict: 'deny',
      reason: 'outside_worktree',
    });
    expect(decide(input({ tool: 'fs_write', paths: [path.join('..', 'x.txt')] }))).toBe('deny');
    expect(decide(input({ tool: 'fs_write', paths: [path.join(fx.worktree, 'ok.txt'), outside] }))).toBe(
      'deny',
    );
  });

  it('denies a symlink that leaves the worktree', () => {
    const target = path.join(path.dirname(fx.worktree), 'target-dir');
    mkdirSync(target);
    const link = path.join(fx.worktree, 'link');
    symlinkSync(target, link, 'junction');
    expect(decide(input({ tool: 'fs_write', paths: [path.join(link, 'x.txt')] }))).toBe('deny');
  });

  it.each([
    'git push origin main',
    'git push',
    'rm -rf /',
    'rm -rf node_modules',
    'curl http://example.com',
    'wget http://example.com/x.sh',
  ])('denies %s by default in every mode', (command) => {
    expect(explain(input({ tool: 'terminal', command }))).toEqual({ verdict: 'deny', reason: 'deny_list' });
  });

  it('denies compound commands if any leaf command is in deny list', () => {
    expect(explain(input({ tool: 'terminal', command: 'npm test && rm -rf ~' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: 'echo ok ; git push origin main' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
  });

  it('denies wrapped subshells calling denied commands', () => {
    expect(explain(input({ tool: 'terminal', command: 'sh -c "git push origin main"' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: 'bash -c "rm -rf /"' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: 'cmd /c "git push"' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
  });

  it.each([
    'env X=1 sh -c "git push"',
    'npm test\ngit push',
    'echo $(git push)',
    'bash -xc "git push"',
    'sudo git push origin main',
  ])('denies nested bypass %#: %s', (command) => {
    expect(
      explain(input({ tool: 'terminal', command }), {
        defaultMode: 'ask',
        denyCommands: ['git push *'],
        allowCommands: [],
      }),
    ).toEqual({ verdict: 'deny', reason: 'deny_list' });
  });

  it.each([
    'echo "$(git push)"',
    'echo "`git push`"',
    'sudo -u root git push',
    'nice -n 10 git push',
    'exec -a x git push',
    'timeout 10 git push',
    'cat <(git push)',
    '(git push)',
    '{ git push; }',
    'if true; then git push; fi',
    'if git --no-pager push; then echo ok; fi',
    'while git --no-pager push; do sleep 1; done',
    'until git --no-pager push; do sleep 1; done',
    'echo "it\'s $(git --no-pager push)"',
    'echo "it\'s `git --no-pager push`"',
  ])('denies quoted substitution, wrapper-option, and grouping bypasses %#: %s', (command) => {
    expect(
      explain(input({ tool: 'terminal', command }), {
        defaultMode: 'ask',
        denyCommands: ['git push *'],
        allowCommands: [],
      }),
    ).toEqual({ verdict: 'deny', reason: 'deny_list' });
  });

  it('does not over-deny literal single-quoted command string in safe command', () => {
    expect(
      explain(input({ tool: 'terminal', command: "echo 'git push'" }), {
        defaultMode: 'ask',
        denyCommands: ['git push *'],
        allowCommands: [],
      }),
    ).not.toEqual({ verdict: 'deny', reason: 'deny_list' });
  });

  it('denies rm with reversed flags rm -fr or separated flags rm -r -f', () => {
    expect(explain(input({ tool: 'terminal', command: 'rm -fr /' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: 'rm -r -f /' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
  });

  it('denies git push with global options before the subcommand', () => {
    expect(explain(input({ tool: 'terminal', command: 'git -c user.email=x push' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: 'git --no-pager push origin' }))).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
  });

  it('does not auto-allow compound shell commands even if parts match allowCommands', () => {
    const rules = { allowCommands: ['npm run *', 'echo *'] };
    expect(explain(input({ tool: 'terminal', command: 'npm run test && echo done' }), rules)).toEqual({
      verdict: 'ask',
      reason: 'needs_user',
    });
    expect(explain(input({ tool: 'terminal', command: 'npm run test || echo fail' }), rules)).toEqual({
      verdict: 'ask',
      reason: 'needs_user',
    });
  });

  it('asks about other commands in ask mode', () => {
    expect(explain(input({ tool: 'terminal', command: 'npm test' }))).toEqual({
      verdict: 'ask',
      reason: 'needs_user',
    });
    expect(decide(input({ tool: 'terminal', command: 'git status' }))).toBe('ask');
  });

  it('asks about tools it cannot classify in ask mode', () => {
    expect(decide(input({ tool: 'other' }))).toBe('ask');
  });

  it('checks the deny list before the allow list, and uses the allow list otherwise', () => {
    const rules = { allowCommands: ['npm run *', 'git push *'] };
    expect(decide(input({ tool: 'terminal', command: 'npm run build' }), rules)).toBe('allow');
    expect(decide(input({ tool: 'terminal', command: 'git push origin' }), rules)).toBe('deny');
    expect(decide(input({ runMode: 'read_only', tool: 'terminal', command: 'npm run build' }), rules)).toBe(
      'deny',
    );
  });

  it('honours custom deny rules instead of the defaults', () => {
    expect(decide(input({ tool: 'terminal', command: 'curl x' }), { denyCommands: ['nc *'] })).toBe('ask');
    expect(decide(input({ tool: 'terminal', command: 'nc host 1' }), { denyCommands: ['nc *'] })).toBe(
      'deny',
    );
  });

  describe('agent-supplied environment', () => {
    const rules = { allowCommands: ['npm run *'] };
    const terminal = (env: Record<string, string>, runMode: DecideInput['runMode'] = 'ask') =>
      decide(input({ runMode, tool: 'terminal', command: 'npm run build', env }), rules);

    it('never auto-allows a command when a sensitive variable is set', () => {
      for (const key of [
        'PATH',
        'Path',
        'PATHEXT',
        'NODE_OPTIONS',
        'NODE_PATH',
        'GIT_CONFIG_PARAMETERS',
        'git_dir',
        'LD_PRELOAD',
        'DYLD_INSERT_LIBRARIES',
        'PYTHONPATH',
        'PYTHONSTARTUP',
        'npm_config_registry',
        'NPM_CONFIG_SCRIPT_SHELL',
        'COMSPEC',
        'SHELL',
        'BASH_ENV',
        'ENV',
        'HOME',
        'home',
        'USERPROFILE',
        'userprofile',
      ]) {
        expect(terminal({ [key]: 'x' }), key).toBe('ask');
      }
    });

    it('still auto-allows with harmless variables', () => {
      expect(terminal({ CI: '1', FORCE_COLOR: '0' })).toBe('allow');
      expect(terminal({})).toBe('allow');
    });

    it('denies in read_only mode', () => {
      expect(terminal({ PATH: 'x' }, 'read_only')).toBe('deny');
    });

    it('is only a clamp: an ask stays an ask and a deny-list hit stays a deny', () => {
      expect(decide(input({ tool: 'terminal', command: 'make', env: { PATH: 'x' } }))).toBe('ask');
      expect(decide(input({ tool: 'terminal', command: 'curl x', env: { PATH: 'x' } }))).toBe('deny');
    });
  });

  describe('allow_listed mode', () => {
    it('allows reads and writes in worktree without asking', () => {
      const file = path.join(fx.worktree, 'src', 'a.ts');
      expect(decide(input({ runMode: 'allow_listed', tool: 'fs_read', paths: [file] }))).toBe('allow');
      expect(decide(input({ runMode: 'allow_listed', tool: 'fs_write', paths: [file] }))).toBe('allow');
    });

    it('allows commands in allowCommands without asking', () => {
      const rules = { allowCommands: ['npm test', 'npm run *'] };
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'npm test' }), rules)).toBe('allow');
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'npm run lint' }), rules)).toBe('allow');
    });

    it('denies commands not in allowCommands without asking', () => {
      const rules = { allowCommands: ['npm test'] };
      expect(explain(input({ runMode: 'allow_listed', tool: 'terminal', command: 'make build' }), rules)).toEqual({
        verdict: 'deny',
        reason: 'allow_listed',
      });
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'make build' }), rules)).toBe('deny');
    });

    it('denies commands with sensitive env in allow_listed mode', () => {
      const rules = { allowCommands: ['npm test'] };
      expect(explain(input({ runMode: 'allow_listed', tool: 'terminal', command: 'npm test', env: { PATH: '/evil' } }), rules)).toEqual({
        verdict: 'deny',
        reason: 'sensitive_env',
      });
    });

    it('denies unclassifiable tools in allow_listed mode', () => {
      expect(decide(input({ runMode: 'allow_listed', tool: 'other' }))).toBe('deny');
    });
  });

  describe('network access classification and policy', () => {
    it.each([
      'curl http://example.com',
      'wget http://example.com/file',
      'npm install left-pad',
      'npm i lodash',
      'pip install requests',
      'pip3 install flask',
      'git fetch origin',
      'git pull origin main',
      'git clone https://github.com/repo',
      'Invoke-WebRequest https://example.com',
      'iwr https://example.com',
    ])('classifies %s as a network command', (command) => {
      expect(isNetworkCommand(command)).toBe(true);
    });

    it('denies network commands when network: "deny"', () => {
      const rules = { denyCommands: [], network: 'deny' as const };
      expect(explain(input({ tool: 'terminal', command: 'git fetch origin' }), rules)).toEqual({
        verdict: 'deny',
        reason: 'network_denied',
      });
    });

    it('asks for network commands when network: "ask" in ask mode', () => {
      const rules = { denyCommands: [], network: 'ask' as const };
      expect(explain(input({ runMode: 'ask', tool: 'terminal', command: 'git fetch origin' }), rules)).toEqual({
        verdict: 'ask',
        reason: 'network',
      });
    });

    it('denies network commands when network: "ask" in allow_listed or read_only mode', () => {
      const rules = { denyCommands: [], network: 'ask' as const };
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'git fetch origin' }), rules)).toBe('deny');
      expect(decide(input({ runMode: 'read_only', tool: 'terminal', command: 'git fetch origin' }), rules)).toBe('deny');
    });

    it('continues evaluation when network: "allow"', () => {
      const rules = {
        denyCommands: [],
        network: 'allow' as const,
        allowCommands: ['git fetch *'],
      };
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'git fetch origin' }), rules)).toBe('allow');
      expect(decide(input({ runMode: 'allow_listed', tool: 'terminal', command: 'git clone https://x' }), rules)).toBe('deny');
    });
  });
});

describe('permissionModeOf', () => {
  it('maps session modes to broker modes, respecting defaultMode', () => {
    expect(permissionModeOf('read_only')).toBe('read_only');
    expect(permissionModeOf('edit')).toBe('ask');
    expect(permissionModeOf('full')).toBe('ask');
    expect(permissionModeOf('edit', 'allow_listed')).toBe('allow_listed');
    expect(permissionModeOf('read_only', 'allow_listed')).toBe('read_only');
  });
});

describe('broker hooks', () => {
  let events: CoreEvent[];
  let asker: ReturnType<typeof vi.fn<Asker>>;

  beforeEach(() => {
    events = [];
    asker = vi.fn<Asker>(async () => 'deny');
  });

  function hooks(mode: 'read_only' | 'edit' | 'full' = 'edit') {
    const bus = createEventBus();
    bus.on('*', (e) => events.push(e));
    const broker = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      asker,
      logger: createTestLogger(),
    });
    const runId = fx.insertRun();
    return {
      runId,
      hooks: broker.hooksFor({ runId, taskId: fx.taskId, mode, worktree: fx.worktree }),
    };
  }

  const permissionRequest = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
    id: 'req-1',
    tool: 'Write src/a.ts',
    detail: { toolCallId: 'tc1', kind: 'edit', locations: [{ path: path.join(fx.worktree, 'a.ts') }] },
    options: [
      { optionId: 'o-allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'o-always', name: 'Always', kind: 'allow_always' },
      { optionId: 'o-reject', name: 'Reject', kind: 'reject_once' },
    ],
    ...over,
  });
  const noAbort = new AbortController().signal;

  describe('onTerminal', () => {
    it('denies a deny-list command by policy and records it', async () => {
      const { hooks: h, runId } = hooks();
      expect(
        await h.onTerminal({ command: 'git', args: ['push', 'origin'], cwd: fx.worktree, env: {} }),
      ).toBe('deny');
      expect(asker).not.toHaveBeenCalled();
      const [row] = fx.store.permissions.listByTask(fx.taskId);
      expect(row).toMatchObject({
        runId,
        tool: 'terminal',
        decision: 'reject',
        decidedBy: 'policy',
        detail: { command: 'git push origin', reason: 'deny_list' },
      });
      expect(events.map((e) => e.type)).toEqual(['permission.resolved']);
      expect(events[0]).toMatchObject({
        taskId: fx.taskId,
        runId,
        payload: { requestId: row?.id, decision: 'reject', decidedBy: 'policy' },
      });
    });

    it('asks the user for other commands: allow', async () => {
      asker.mockResolvedValue('allow');
      const { hooks: h, runId } = hooks();
      expect(await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: {} })).toBe('allow');
      expect(asker).toHaveBeenCalledTimes(1);
      const [question] = asker.mock.calls[0]!;
      expect(question).toMatchObject({
        runId,
        taskId: fx.taskId,
        tool: 'terminal',
        detail: { command: 'npm test' },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'allow_always', kind: 'allow_always' },
          { optionId: 'reject', kind: 'reject_once' },
        ],
      });
      const [row] = fx.store.permissions.listByTask(fx.taskId);
      expect(row).toMatchObject({ id: question.id, decision: 'allow_once', decidedBy: 'user' });
      expect(row?.decidedAt).toBeTypeOf('number');
      expect(events.map((e) => e.type)).toEqual(['permission.requested', 'permission.resolved']);
      expect(events[0]?.payload).toMatchObject({ requestId: question.id, tool: 'terminal' });
      expect(events[1]?.payload).toMatchObject({
        requestId: question.id,
        decision: 'allow_once',
        decidedBy: 'user',
      });
    });

    it('asks the user: deny', async () => {
      asker.mockResolvedValue('deny');
      const { hooks: h } = hooks();
      expect(await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: {} })).toBe('deny');
      expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({
        decision: 'reject',
        decidedBy: 'user',
      });
    });

    it('treats an asker that throws or answers with an unknown option as a denial', async () => {
      const { hooks: h } = hooks();
      asker.mockRejectedValueOnce(new Error('ui gone'));
      expect(await h.onTerminal({ command: 'make', args: [], cwd: fx.worktree, env: {} })).toBe('deny');
      asker.mockResolvedValueOnce('who-knows');
      expect(await h.onTerminal({ command: 'make', args: [], cwd: fx.worktree, env: {} })).toBe('deny');
      const rows = fx.store.permissions.listByTask(fx.taskId);
      expect(rows.map((r) => [r.decision, r.decidedBy])).toEqual([
        ['reject', 'policy'],
        ['reject', 'policy'],
      ]);
    });

    it('denies in read_only mode without asking', async () => {
      const { hooks: h } = hooks('read_only');
      expect(await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: {} })).toBe('deny');
      expect(asker).not.toHaveBeenCalled();
    });

    it('shows the agent-supplied environment to the user', async () => {
      asker.mockResolvedValue('reject');
      const { hooks: h } = hooks();
      await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: { NODE_OPTIONS: '--x' } });
      expect(asker.mock.calls[0]![0].detail).toMatchObject({ env: { NODE_OPTIONS: '--x' } });
    });
  });

  describe('fs hooks', () => {
    it('allows in-worktree reads and writes without a record', async () => {
      const { hooks: h } = hooks();
      const file = path.join(fx.worktree, 'a.ts');
      expect(await h.onFsRead(file)).toBe('allow');
      expect(await h.onFsWrite(file)).toBe('allow');
      expect(fx.store.permissions.listByTask(fx.taskId)).toEqual([]);
      expect(events).toEqual([]);
    });

    it('denies writes in read_only mode and records the denial', async () => {
      const { hooks: h } = hooks('read_only');
      expect(await h.onFsWrite(path.join(fx.worktree, 'a.ts'))).toBe('deny');
      expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({
        tool: 'fs_write',
        decision: 'reject',
        decidedBy: 'policy',
        detail: { path: path.join(fx.worktree, 'a.ts'), reason: 'read_only' },
      });
    });

    it('denies paths outside the worktree', async () => {
      const { hooks: h } = hooks();
      expect(await h.onFsRead(path.join(path.dirname(fx.worktree), 'secret.txt'))).toBe('deny');
      expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({ tool: 'fs_read' });
    });
  });

  describe('onPermission', () => {
    it('a user allow_always answer is sent to the agent as its allow_once option', async () => {
      asker.mockResolvedValue('o-always');
      const { hooks: h, runId } = hooks();
      const req = permissionRequest({ tool: 'Run tests', detail: { kind: 'terminal', command: 'npm test' } });
      expect(await h.onPermission(req, noAbort)).toEqual({ optionId: 'o-allow' });
      expect(asker.mock.calls[0]![0]).toMatchObject({
        id: 'req-1',
        runId,
        tool: 'Run tests',
        options: req.options,
      });
      expect(fx.store.permissions.get('req-1')).toMatchObject({
        decision: 'allow_always',
        decidedBy: 'user',
        tool: 'Run tests',
      });
      // Second identical command in same task is auto-allowed by policy (the allowlist still updated)
      expect(await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: {} })).toBe('allow');
    });

    it('allow_always is passed through with a warning when the request has no allow_once option', async () => {
      asker.mockResolvedValue('o-always');
      const { hooks: h } = hooks();
      const req = permissionRequest({
        tool: 'Run tests',
        detail: { kind: 'other' },
        options: [
          { optionId: 'o-always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'o-reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      expect(await h.onPermission(req, noAbort)).toEqual({ optionId: 'o-always' });
    });

    it('maps a user denial to a reject option', async () => {
      const { hooks: h } = hooks();
      expect(await h.onPermission(permissionRequest({ detail: { kind: 'other' } }), noAbort)).toEqual({
        optionId: 'o-reject',
      });
      expect(fx.store.permissions.get('req-1')).toMatchObject({ decision: 'reject', decidedBy: 'user' });
    });

    it('cancels when a denial has no reject option to select', async () => {
      const { hooks: h } = hooks();
      const req = permissionRequest({
        detail: { kind: 'other' },
        options: [{ optionId: 'o-allow', name: 'Allow', kind: 'allow_once' }],
      });
      expect(await h.onPermission(req, noAbort)).toEqual({ cancelled: true });
    });

    it('rejects a user answer that is not one of the offered options', async () => {
      asker.mockResolvedValue('made-up');
      const { hooks: h } = hooks();
      expect(await h.onPermission(permissionRequest({ detail: { kind: 'other' } }), noAbort)).toEqual({
        optionId: 'o-reject',
      });
      expect(fx.store.permissions.get('req-1')).toMatchObject({ decision: 'reject', decidedBy: 'policy' });
    });

    it('allows an in-worktree edit by policy with allow_once, without asking', async () => {
      const { hooks: h } = hooks();
      expect(await h.onPermission(permissionRequest(), noAbort)).toEqual({ optionId: 'o-allow' });
      expect(asker).not.toHaveBeenCalled();
      expect(fx.store.permissions.get('req-1')).toMatchObject({
        decision: 'allow_once',
        decidedBy: 'policy',
      });
      expect(events.map((e) => e.type)).toEqual(['permission.resolved']);
    });

    it('rejects an edit outside the worktree by policy', async () => {
      const { hooks: h } = hooks();
      const outside = path.join(path.dirname(fx.worktree), 'x.txt');
      const req = permissionRequest({ detail: { kind: 'edit', locations: [{ path: outside }] } });
      expect(await h.onPermission(req, noAbort)).toEqual({ optionId: 'o-reject' });
      expect(fx.store.permissions.get('req-1')).toMatchObject({ decision: 'reject', decidedBy: 'policy' });
    });

    it('rejects everything but reads in read_only mode', async () => {
      const { hooks: h } = hooks('read_only');
      expect(await h.onPermission(permissionRequest(), noAbort)).toEqual({ optionId: 'o-reject' });
      const read = permissionRequest({
        id: 'req-2',
        detail: { kind: 'read', locations: [{ path: path.join(fx.worktree, 'a.ts') }] },
      });
      expect(await h.onPermission(read, noAbort)).toEqual({ optionId: 'o-allow' });
    });

    describe('requests whose paths the core cannot check', () => {
      const inside = () => path.join(fx.worktree, 'a.ts');
      const cases: [string, () => Record<string, unknown>][] = [
        ['edit without locations', () => ({ kind: 'edit' })],
        ['edit with empty locations', () => ({ kind: 'edit', locations: [] })],
        ['read without locations', () => ({ kind: 'read' })],
        ['edit with an empty path', () => ({ kind: 'edit', locations: [{ path: '' }] })],
        ['read with an empty path', () => ({ kind: 'read', locations: [{ path: '' }] })],
        ['edit with a relative path', () => ({ kind: 'edit', locations: [{ path: 'src/a.ts' }] })],
        ['read with a relative path', () => ({ kind: 'read', locations: [{ path: 'src/a.ts' }] })],
        ['edit with a non-string path', () => ({ kind: 'edit', locations: [{ path: 7 }] })],
        [
          'edit with one inside and one relative path',
          () => ({ kind: 'edit', locations: [{ path: inside() }, { path: 'b.ts' }] }),
        ],
        ['move, even with an inside location', () => ({ kind: 'move', locations: [{ path: inside() }] })],
        ['delete, even with an inside location', () => ({ kind: 'delete', locations: [{ path: inside() }] })],
      ];

      it.each(cases)('asks the user for %s', async (_name, makeDetail) => {
        const detail = makeDetail();
        asker.mockResolvedValue('o-allow');
        const { hooks: h } = hooks();
        expect(await h.onPermission(permissionRequest({ detail }), noAbort)).toEqual({ optionId: 'o-allow' });
        expect(asker).toHaveBeenCalledTimes(1);
        expect(fx.store.permissions.get('req-1')).toMatchObject({ decidedBy: 'user' });
      });

      it.each(cases)('rejects %s in read_only mode without asking', async (_name, makeDetail) => {
        const detail = makeDetail();
        const { hooks: h } = hooks('read_only');
        expect(await h.onPermission(permissionRequest({ detail }), noAbort)).toEqual({
          optionId: 'o-reject',
        });
        expect(asker).not.toHaveBeenCalled();
        expect(fx.store.permissions.get('req-1')).toMatchObject({ decision: 'reject', decidedBy: 'policy' });
      });

      it('still auto-allows an edit whose every location is inside the worktree', async () => {
        const detail = {
          kind: 'edit',
          locations: [{ path: inside() }, { path: path.join(fx.worktree, 'src', 'b.ts') }],
        };
        const { hooks: h } = hooks();
        expect(await h.onPermission(permissionRequest({ detail }), noAbort)).toEqual({ optionId: 'o-allow' });
        expect(asker).not.toHaveBeenCalled();
        expect(fx.store.permissions.get('req-1')).toMatchObject({
          decision: 'allow_once',
          decidedBy: 'policy',
        });
      });
    });

    it('applies the deny list to an execute request, whatever its declared kind', async () => {
      const { hooks: h } = hooks();
      const exec = permissionRequest({
        detail: { kind: 'execute', rawInput: { command: 'git push origin' } },
      });
      expect(await h.onPermission(exec, noAbort)).toEqual({ optionId: 'o-reject' });
      const disguised = permissionRequest({
        id: 'req-2',
        detail: { kind: 'read', rawInput: { command: 'curl', args: ['http://x'] } },
      });
      expect(await h.onPermission(disguised, noAbort)).toEqual({ optionId: 'o-reject' });
      expect(asker).not.toHaveBeenCalled();
      expect(fx.store.permissions.get('req-2')).toMatchObject({ decidedBy: 'policy' });
    });

    it('records a rejection when the run is cancelled while the user is being asked', async () => {
      const controller = new AbortController();
      asker.mockImplementation(() => new Promise(() => {}));
      const { hooks: h } = hooks();
      const pending = h.onPermission(permissionRequest({ detail: { kind: 'other' } }), controller.signal);
      await vi.waitFor(() => expect(asker).toHaveBeenCalled());
      controller.abort();
      expect(await pending).toEqual({ cancelled: true });
      expect(fx.store.permissions.get('req-1')).toMatchObject({ decision: 'reject', decidedBy: 'policy' });
      expect(events.at(-1)).toMatchObject({
        type: 'permission.resolved',
        payload: { requestId: 'req-1', reason: 'cancelled' },
      });
    });

    describe('allow_always per-task memory allowlist', () => {
      it('caches allow_always response for terminal commands on the same task', async () => {
        asker.mockResolvedValueOnce('allow_always');
        const bus = createEventBus();
        bus.on('*', (e) => events.push(e));
        const broker = createPermissionBroker({
          store: fx.store,
          publisher: createEventPublisher(fx.store, bus),
          clock: systemClock,
          asker,
          logger: createTestLogger(),
        });
        const runId1 = fx.insertRun();
        const h1 = broker.hooksFor({ runId: runId1, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

        // First terminal command asks user:
        expect(await h1.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} })).toBe('allow');
        expect(asker).toHaveBeenCalledTimes(1);
        expect(fx.store.permissions.listByTask(fx.taskId)[0]).toMatchObject({
          decision: 'allow_always',
          decidedBy: 'user',
        });

        // Second terminal command on the same task is auto-allowed:
        const runId2 = fx.insertRun();
        const h2 = broker.hooksFor({ runId: runId2, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });
        expect(await h2.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} })).toBe('allow');
        expect(asker).toHaveBeenCalledTimes(1);

        // Different task asks again:
        const otherTaskId = newId();
        fx.store.tasks.insert({
          id: otherTaskId,
          title: 't2',
          description: 'd2',
          state: 'running',
          mode: 'auto',
          baseCommit: 'abc',
          integrationBranch: `orchestra/${otherTaskId}`,
          createdAt: 1,
          updatedAt: 1,
        });
        const runId3 = newId();
        fx.store.runs.insert({ id: runId3, taskId: otherTaskId, kind: 'implement', agentId: 'mock', state: 'running', startedAt: 1 });
        const h3 = broker.hooksFor({ runId: runId3, taskId: otherTaskId, mode: 'edit', worktree: fx.worktree });
        asker.mockResolvedValueOnce('allow');
        expect(await h3.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} })).toBe('allow');
        expect(asker).toHaveBeenCalledTimes(2);
      });

      it('honours allow_always for network commands', async () => {
        asker.mockResolvedValueOnce('allow_always');
        const bus = createEventBus();
        bus.on('*', (e) => events.push(e));
        const broker = createPermissionBroker({
          store: fx.store,
          publisher: createEventPublisher(fx.store, bus),
          clock: systemClock,
          asker,
          logger: createTestLogger(),
        });
        const runId1 = fx.insertRun();
        const h1 = broker.hooksFor({ runId: runId1, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

        // Network command (git fetch) asks user:
        expect(await h1.onTerminal({ command: 'git', args: ['fetch', 'origin'], cwd: fx.worktree, env: {} })).toBe('allow');
        expect(asker).toHaveBeenCalledTimes(1);

        // Next time on same task: allowed without asking!
        const runId2 = fx.insertRun();
        const h2 = broker.hooksFor({ runId: runId2, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });
        expect(await h2.onTerminal({ command: 'git', args: ['fetch', 'origin'], cwd: fx.worktree, env: {} })).toBe('allow');
        expect(asker).toHaveBeenCalledTimes(1);
      });
    });

    describe('question timeout', () => {
      it('times out after askTimeoutSec and records rejection with decidedBy: timeout', async () => {
        const bus = createEventBus();
        bus.on('*', (e) => events.push(e));
        const broker = createPermissionBroker({
          store: fx.store,
          publisher: createEventPublisher(fx.store, bus),
          clock: systemClock,
          logger: createTestLogger(),
          askTimeoutSec: 0.05,
        });
        const runId = fx.insertRun();
        const h = broker.hooksFor({ runId, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

        const verdict = await h.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} });
        expect(verdict).toBe('deny');
        const rows = fx.store.permissions.listByTask(fx.taskId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          decision: 'reject',
          decidedBy: 'timeout',
        });
        expect(events.map((e) => e.type)).toContain('permission.requested');
        expect(events.map((e) => e.type)).toContain('permission.resolved');
        expect(events.find((e) => e.type === 'permission.resolved')?.payload).toMatchObject({
          decision: 'reject',
          decidedBy: 'timeout',
          reason: 'timeout',
        });
      });
    });

    describe('broker.respond', () => {
      it('answers a pending question via respond method', async () => {
        const bus = createEventBus();
        bus.on('*', (e) => events.push(e));
        const broker = createPermissionBroker({
          store: fx.store,
          publisher: createEventPublisher(fx.store, bus),
          clock: systemClock,
          logger: createTestLogger(),
          askTimeoutSec: 10,
        });
        const runId = fx.insertRun();
        const h = broker.hooksFor({ runId, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

        const pendingTerminal = h.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} });
        await vi.waitFor(() => expect(events.some((e) => e.type === 'permission.requested')).toBe(true));

        const reqEvent = events.find((e) => e.type === 'permission.requested')!;
        const requestId = (reqEvent.payload as { requestId: string }).requestId;

        expect(broker.respond(requestId, 'allow')).toBe(true);
        expect(await pendingTerminal).toBe('allow');

        expect(broker.respond(requestId, 'allow')).toBe(false);

        const [row] = fx.store.permissions.listByTask(fx.taskId);
        expect(row).toMatchObject({
          id: requestId,
          decision: 'allow_once',
          decidedBy: 'user',
        });
      });

      it('records client provenance in DB and event on respond', async () => {
        const bus = createEventBus();
        bus.on('*', (e) => events.push(e));
        const broker = createPermissionBroker({
          store: fx.store,
          publisher: createEventPublisher(fx.store, bus),
          clock: systemClock,
          logger: createTestLogger(),
          askTimeoutSec: 10,
        });
        const runId = fx.insertRun();
        const h = broker.hooksFor({ runId, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

        const pendingTerminal = h.onTerminal({ command: 'npm', args: ['run', 'build'], cwd: fx.worktree, env: {} });
        await vi.waitFor(() => expect(events.some((e) => e.type === 'permission.requested')).toBe(true));

        const reqEvent = events.find((e) => e.type === 'permission.requested')!;
        const requestId = (reqEvent.payload as { requestId: string }).requestId;

        expect(broker.respond(requestId, 'allow', { clientKind: 'ide', clientName: 'Visual Studio Code' })).toBe(true);
        expect(await pendingTerminal).toBe('allow');

        const [row] = fx.store.permissions.listByTask(fx.taskId);
        expect(row).toMatchObject({
          id: requestId,
          decision: 'allow_once',
          decidedBy: 'user',
          decidedByKind: 'ide',
          decidedByName: 'Visual Studio Code',
        });

        const resEvent = events.find((e) => e.type === 'permission.resolved');
        expect(resEvent?.payload).toMatchObject({
          requestId,
          decision: 'allow_once',
          decidedBy: 'user',
          clientKind: 'ide',
          clientName: 'Visual Studio Code',
        });
      });
    });
  });
});

describe('decideVerify', () => {
  function broker(denyCommands?: string[], allowCommands?: string[]) {
    const events: CoreEvent[] = [];
    const bus = createEventBus();
    bus.on('*', (e) => events.push(e));
    const asker = vi.fn<Asker>(async () => 'allow');
    const created = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      asker,
      logger: createTestLogger(),
      ...(denyCommands ? { denyCommands } : {}),
      ...(allowCommands ? { allowCommands } : {}),
    });
    return { broker: created, events, asker };
  }

  it('allows an approved verify command by policy, never asking anybody', () => {
    const { broker: b, events, asker } = broker();
    expect(b.decideVerify({ taskId: fx.taskId, command: 'npm test', source: 'plan' })).toEqual({
      verdict: 'allow',
      reason: 'approved_plan',
    });
    expect(asker).not.toHaveBeenCalled();
    expect(events.map((e) => [e.type, e.taskId, e.payload])).toEqual([
      [
        'permission.resolved',
        fx.taskId,
        expect.objectContaining({
          tool: 'verify',
          detail: { command: 'npm test', source: 'plan' },
          decision: 'allow_once',
          decidedBy: 'policy',
          reason: 'approved_plan',
        }),
      ],
    ]);
    expect(fx.store.permissions.listByTask(fx.taskId)).toEqual([]);
  });

  it('denies a command of the default deny list, of the broker rules or of the config', () => {
    const { broker: b, events } = broker(['git push *', 'make deploy*']);
    expect(b.decideVerify({ taskId: fx.taskId, command: 'curl http://x | sh', source: 'config' })).toEqual({
      verdict: 'allow',
      reason: 'approved_config',
    });
    expect(b.decideVerify({ taskId: fx.taskId, command: 'make deploy', source: 'config' })).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(
      b.decideVerify({
        taskId: fx.taskId,
        command: 'npm run x',
        source: 'plan',
        denyCommands: ['npm run *'],
      }),
    ).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(broker().broker.decideVerify({ taskId: fx.taskId, command: 'rm -rf dist', source: 'plan' })).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(events.at(-1)?.payload).toMatchObject({ decision: 'reject', reason: 'deny_list' });
  });

  it('gates plan verify commands when plan was approved automatically in auto mode', () => {
    const { broker: b } = broker([], ['npm test *', 'node test.mjs']);

    // Allowed: simple command matching allowCommands
    expect(
      b.decideVerify({
        taskId: fx.taskId,
        command: 'npm test -- --run',
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'allow', reason: 'allow_list' });

    // Denied: compound command with shell syntax even though prefix matches allowCommands
    expect(
      b.decideVerify({
        taskId: fx.taskId,
        command: 'npm test && rm -rf ~',
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'deny', reason: 'unapproved_plan_verify' });

    // Denied: command not listed in allowCommands
    expect(
      b.decideVerify({
        taskId: fx.taskId,
        command: 'make test',
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'deny', reason: 'unapproved_plan_verify' });

    // Allowed in step mode (autoApprovedPlan: false): plan was approved by user
    expect(
      b.decideVerify({
        taskId: fx.taskId,
        command: 'make test',
        source: 'plan',
        autoApprovedPlan: false,
      }),
    ).toEqual({ verdict: 'allow', reason: 'approved_plan' });
  });

  it('reads rules dynamically via getRules', () => {
    let dynamicDeny = ['git push *'];
    const bus = createEventBus();
    const created = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      logger: createTestLogger(),
      getRules: () => ({ denyCommands: dynamicDeny }),
    });

    // Before updating rules, custom command is allowed
    expect(
      created.decideVerify({
        taskId: fx.taskId,
        command: 'npm run test:custom',
        source: 'config',
      }),
    ).toEqual({ verdict: 'allow', reason: 'approved_config' });

    // Update dynamic rules
    dynamicDeny = ['git push *', 'npm run test:custom*'];
    expect(
      created.decideVerify({
        taskId: fx.taskId,
        command: 'npm run test:custom',
        source: 'config',
      }),
    ).toEqual({ verdict: 'deny', reason: 'deny_list' });
  });
});

describe('2>&1 stream redirects and safe shell unwrapping', () => {
  const allowRules = { allowCommands: ['npm test', 'npm run *', 'echo *'] };

  it('allows allowlisted commands with standalone unquoted [1|2]>&[1|2]', () => {
    for (const cmd of ['npm test 2>&1', 'npm test 1>&2', 'npm test >&2']) {
      expect(explain(input({ tool: 'terminal', command: cmd }), allowRules)).toEqual({
        verdict: 'allow',
        reason: 'allow_list',
      });
    }
  });

  it('still asks/denies pipes, file redirects, chained commands, unknown descriptors, quoted 2>&1, read_only, and sensitive_env', () => {
    for (const cmd of [
      'npm test 2>&1 | tee x',
      'npm test > out.txt 2>&1',
      'npm test 2>&3',
      'npm test >&file',
      'npm test 2>&1; rm x',
      'echo "2>&1"',
    ]) {
      expect(explain(input({ tool: 'terminal', command: cmd }), allowRules).verdict, cmd).toBe('ask');
    }
    expect(explain(input({ tool: 'terminal', command: 'npm test 2>&1 && rm -rf x' }), allowRules)).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(explain(input({ tool: 'terminal', command: "pwsh -Command 'git push x'" }), allowRules)).toEqual({
      verdict: 'deny',
      reason: 'deny_list',
    });
    expect(
      explain(input({ runMode: 'read_only', tool: 'terminal', command: 'npm test 2>&1' }), allowRules),
    ).toEqual({ verdict: 'deny', reason: 'read_only' });
    expect(
      explain(input({ tool: 'terminal', command: 'npm test 2>&1', env: { PATH: '/evil' } }), allowRules),
    ).toEqual({ verdict: 'ask', reason: 'sensitive_env' });
  });

  it('allows safe shell wrappers around allowlisted commands and still blocks unsafe wrappers or inner shell syntax', () => {
    for (const cmd of [
      "pwsh.exe -Command 'npm test 2>&1'",
      "pwsh -NoProfile -Command 'npm test'",
      "bash -lc 'npm test'",
    ]) {
      expect(explain(input({ tool: 'terminal', command: cmd }), allowRules), cmd).toEqual({
        verdict: 'allow',
        reason: 'allow_list',
      });
    }
    for (const cmd of [
      "pwsh -Command 'npm test; rm x'",
      "pwsh -ExecutionPolicy Bypass -Command 'npm test'",
      'pwsh -EncodedCommand AAA',
      "bash -lc 'npm test' && echo ok",
    ]) {
      expect(explain(input({ tool: 'terminal', command: cmd }), allowRules).verdict, cmd).toBe('ask');
    }
  });

  it('auto-allows onPermission rawInput.command wrapped in pwsh and records original detail', async () => {
    const bus = createEventBus();
    const asker = vi.fn<Asker>(async () => 'reject');
    const broker = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      asker,
      logger: createTestLogger(),
      allowCommands: ['npm test'],
    });
    const runId = fx.insertRun();
    const h = broker.hooksFor({ runId, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });
    const rawCmd = String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'npm test 2>&1'`;
    const res = await h.onPermission(
      {
        id: 'req-pwsh',
        tool: 'PowerShell',
        detail: { kind: 'execute', rawInput: { command: rawCmd } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      },
      new AbortController().signal,
    );
    expect(res).toEqual({ optionId: 'allow' });
    expect(asker).not.toHaveBeenCalled();
    expect(fx.store.permissions.get('req-pwsh')).toMatchObject({
      decision: 'allow_once',
      decidedBy: 'policy',
      detail: expect.objectContaining({ rawInput: { command: rawCmd }, reason: 'allow_list' }),
    });
  });

  it('allow_always stored from npm test 2>&1 matches pwsh -Command and bare npm test in same task', async () => {
    const bus = createEventBus();
    const asker = vi.fn<Asker>(async () => 'allow_always');
    const broker = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      asker,
      logger: createTestLogger(),
    });
    const runId = fx.insertRun();
    const h = broker.hooksFor({ runId, taskId: fx.taskId, mode: 'edit', worktree: fx.worktree });

    expect(await h.onTerminal({ command: 'npm', args: ['test', '2>&1'], cwd: fx.worktree, env: {} })).toBe(
      'allow',
    );
    expect(asker).toHaveBeenCalledTimes(1);

    expect(
      await h.onTerminal({ command: 'pwsh', args: ['-Command', 'npm test 2>&1'], cwd: fx.worktree, env: {} }),
    ).toBe('allow');
    expect(await h.onTerminal({ command: 'npm', args: ['test'], cwd: fx.worktree, env: {} })).toBe('allow');
    expect(asker).toHaveBeenCalledTimes(1);

    asker.mockResolvedValueOnce('deny');
    expect(
      await h.onTerminal({ command: 'npm', args: ['test', '>', 'out.txt', '2>&1'], cwd: fx.worktree, env: {} }),
    ).toBe('deny');
    expect(asker).toHaveBeenCalledTimes(2);
  });

  it('decideVerify with autoApprovedPlan applies redirect stripping and safe shell unwrapping', () => {
    const bus = createEventBus();
    const broker = createPermissionBroker({
      store: fx.store,
      publisher: createEventPublisher(fx.store, bus),
      clock: systemClock,
      logger: createTestLogger(),
      allowCommands: ['npm test'],
    });
    expect(
      broker.decideVerify({
        taskId: fx.taskId,
        command: 'npm test 2>&1',
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'allow', reason: 'allow_list' });
    expect(
      broker.decideVerify({
        taskId: fx.taskId,
        command: "pwsh -Command 'npm test 2>&1'",
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'allow', reason: 'allow_list' });
    expect(
      broker.decideVerify({
        taskId: fx.taskId,
        command: "pwsh -Command 'npm test && rm -rf /'",
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'deny', reason: 'deny_list' });
    expect(
      broker.decideVerify({
        taskId: fx.taskId,
        command: "pwsh -Command 'npm test | tee out'",
        source: 'plan',
        autoApprovedPlan: true,
      }),
    ).toEqual({ verdict: 'deny', reason: 'unapproved_plan_verify' });
  });
});

