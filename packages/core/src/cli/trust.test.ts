import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from './cli.ts';
import type { CliIo } from './io.ts';
import { getRepoTrustMap } from '../config/trust.ts';
import { repoHash } from '../util/paths.ts';

const TMP_ROOT = path.join(process.cwd(), '.tmp', 'test-cli-trust');
let testDir: string;
let homeDir: string;
let repoDir: string;

beforeEach(() => {
  const nonce = Math.random().toString(36).slice(2);
  testDir = path.join(TMP_ROOT, nonce);
  homeDir = path.join(testDir, 'home');
  repoDir = path.join(testDir, 'repo');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(repoDir, '.orchestra'), { recursive: true });
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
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

describe('orchestra trust CLI', () => {
  it('shows help with --help', async () => {
    const { io, stdout } = capture();
    const code = await runCli(['trust', '--help'], io);
    expect(code).toBe(0);
    expect(stdout()).toContain('Usage: orchestra trust');
  });

  it('fails with code 2 when --repo is missing', async () => {
    const { io, stderr } = capture();
    const code = await runCli(['trust'], io);
    expect(code).toBe(2);
    expect(stderr()).toContain('--repo is required');
  });

  it('approves a specific agent with --repo and --agent', async () => {
    const repoConfig = {
      version: 1,
      agents: {
        custom: { transport: 'acp', command: 'custom-bin' },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const { io, stdout } = capture();
    const code = await runCli(['trust', '--repo', repoDir, '--agent', 'custom', '--home', homeDir], io);
    expect(code).toBe(0);
    expect(stdout()).toContain('Approved trust for agent "custom"');

    const trustMap = getRepoTrustMap(homeDir);
    const hash = repoHash(repoDir);
    expect(trustMap[hash]?.custom).toBeDefined();
  });

  it('approves all repo agents requiring trust when --agent is omitted', async () => {
    const repoConfig = {
      version: 1,
      agents: {
        agent1: { transport: 'acp', command: 'bin-1' },
        agent2: { transport: 'acp', command: 'bin-2' },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    const { io, stdout } = capture();
    const code = await runCli(['trust', '--repo', repoDir, '--home', homeDir], io);
    expect(code).toBe(0);
    expect(stdout()).toContain('agent1');
    expect(stdout()).toContain('agent2');

    const trustMap = getRepoTrustMap(homeDir);
    const hash = repoHash(repoDir);
    expect(trustMap[hash]?.agent1).toBeDefined();
    expect(trustMap[hash]?.agent2).toBeDefined();
  });

  it('checks trust status with --check', async () => {
    const repoConfig = {
      version: 1,
      agents: {
        untrusted: { transport: 'acp', command: 'untrusted-bin' },
      },
    };
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify(repoConfig),
    );

    // Initial check: untrusted -> exit code 1
    const { io: io1, stdout: out1 } = capture();
    const code1 = await runCli(['trust', '--repo', repoDir, '--check', '--home', homeDir], io1);
    expect(code1).toBe(1);
    expect(out1()).toContain('untrusted: untrusted');

    // Approve
    const { io: ioApprove } = capture();
    await runCli(['trust', '--repo', repoDir, '--agent', 'untrusted', '--home', homeDir], ioApprove);

    // Re-check: trusted -> exit code 0
    const { io: io2, stdout: out2 } = capture();
    const code2 = await runCli(['trust', '--repo', repoDir, '--check', '--home', homeDir], io2);
    expect(code2).toBe(0);
    expect(out2()).toContain('untrusted: trusted');
  });

  it('lists, checks and approves the repo verify commands', async () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      JSON.stringify({ version: 1, verify: ['npm test'] }),
    );

    const { io: io1, stdout: out1 } = capture();
    expect(await runCli(['trust', '--repo', repoDir, '--check', '--home', homeDir], io1)).toBe(1);
    expect(out1()).toContain('verify: untrusted');
    expect(out1()).toContain('npm test');

    const { io: io2, stdout: out2 } = capture();
    expect(await runCli(['trust', '--repo', repoDir, '--home', homeDir], io2)).toBe(0);
    expect(out2()).toContain('Approved trust for the verify commands');
    expect(out2()).toContain('npm test');

    const { io: io3, stdout: out3 } = capture();
    expect(await runCli(['trust', '--repo', repoDir, '--list', '--home', homeDir], io3)).toBe(0);
    expect(out3()).toContain('verify: trusted');
  });

  it('exits with code 1 and writes error to stderr when config JSON is corrupted with --check', async () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      '{ invalid json',
    );

    const { io, stderr } = capture();
    const code = await runCli(['trust', '--repo', repoDir, '--check', '--home', homeDir], io);
    expect(code).toBe(1);
    expect(stderr()).toContain('Failed to parse');
  });

  it('exits with code 1 and writes error to stderr when config JSON is corrupted with --list', async () => {
    writeFileSync(
      path.join(repoDir, '.orchestra', 'orchestra.config.json'),
      '{ invalid json',
    );

    const { io, stderr } = capture();
    const code = await runCli(['trust', '--repo', repoDir, '--list', '--home', homeDir], io);
    expect(code).toBe(1);
    expect(stderr()).toContain('Failed to parse');
  });
});
