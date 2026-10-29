import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  getProcessInfo,
  isAlive,
  isOrchestraRunProcess,
  killTree,
  readProcessCmdline,
} from './process-tree.ts';

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('isOrchestraRunProcess', () => {
  it('returns false for empty/unknown cmdline (fail-closed)', () => {
    expect(isOrchestraRunProcess(999_999_999)).toBe(false);
  });

  it('detects orchestra marker in this process cmdline when present', () => {
    const cmd = readProcessCmdline(process.pid);
    if (cmd.toLowerCase().includes('orchestra')) {
      expect(isOrchestraRunProcess(process.pid)).toBe(true);
    } else {
      expect(isOrchestraRunProcess(process.pid)).toBe(false);
    }
  });
});

describe('killTree', () => {
  it('kills a process and the child it spawned', async () => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log(c.pid);
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ['-e', parentScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const childPid = await new Promise<number>((resolve) =>
      parent.stdout.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))),
    );
    expect(isAlive(parent.pid!)).toBe(true);
    expect(isAlive(childPid)).toBe(true);

    await killTree(parent.pid!);
    await waitUntil(() => !isAlive(parent.pid!) && !isAlive(childPid));
  }, 20_000);

  it('is a no-op for a pid that is gone', async () => {
    const p = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((r) => p.on('exit', r));
    await expect(killTree(p.pid!)).resolves.toBeUndefined();
    expect(isAlive(p.pid!)).toBe(false);
  });
});

describe('getProcessInfo', () => {
  it('returns cmdline containing node and startedAtMs for current process', () => {
    const info = getProcessInfo(process.pid);
    expect(info).toBeDefined();
    expect(info!.cmdline.toLowerCase()).toContain('node');
    const now = Date.now();
    const approxStart = now - process.uptime() * 1000;
    expect(info!.startedAtMs).toBeGreaterThan(approxStart - 10_000);
    expect(info!.startedAtMs).toBeLessThanOrEqual(now);
  });

  it('returns undefined for non-existent pid', () => {
    expect(getProcessInfo(999_999_999)).toBeUndefined();
  });
});
