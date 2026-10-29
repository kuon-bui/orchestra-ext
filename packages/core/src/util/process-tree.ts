import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** True while a process with this pid exists (EPERM means it exists but belongs to someone else). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Best-effort cmdline for `pid`. Empty string when unavailable.
 * POSIX: `/proc/<pid>/cmdline`. Windows: `wmic process ... CommandLine`.
 */
export function readProcessCmdline(pid: number, platform: NodeJS.Platform = process.platform): string {
  try {
    if (platform === 'win32') {
      const out = execFileSync(
        'wmic',
        ['process', 'where', `ProcessId=${pid}`, 'get', 'CommandLine', '/value'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000 },
      );
      const m = /CommandLine=(.*)/i.exec(out);
      return (m?.[1] ?? '').trim();
    }
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch {
    return '';
  }
}

/** Markers that an orchestra agent / mock / core child is likely to carry on its argv. */
const ORCHESTRA_CMDLINE_MARKERS = ['mock-agent', '@orchestra/mock-agent', 'orchestra', 'MOCK_AGENT'] as const;

/**
 * True when cmdline looks like an Orchestra-spawned run process.
 * Fail-closed: empty/unknown cmdline → false (do not kill).
 */
export function isOrchestraRunProcess(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const cmdline = readProcessCmdline(pid, platform).toLowerCase();
  if (cmdline.length === 0) return false;
  return ORCHESTRA_CMDLINE_MARKERS.some((m) => cmdline.includes(m.toLowerCase()));
}

/**
 * Force-kills `pid` and its descendants. POSIX: the process must have been spawned with
 * `detached: true` so it leads its own process group, which is killed as a whole. Windows:
 * `taskkill /T` walks the parent links, so call this while the root is still alive. Never throws;
 * resolves once the kill has been issued (taskkill has returned).
 */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, async () => {
        let attempts = 0;
        while (isAlive(pid) && attempts++ < 30) {
          await new Promise((r) => setTimeout(r, 50));
        }
        resolve();
      });
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  return Promise.resolve();
}

/**
 * Kills what is left of the process group led by `pid` after the leader itself has exited (POSIX
 * only; the pid alone is never signalled, since it may have been reused). On Windows this is a
 * no-op: `taskkill /T` cannot find descendants once their parent is gone (that would need a Job
 * Object). Never throws.
 */
export function killOrphanedGroup(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // ESRCH: nothing left in the group.
    }
  }
  return Promise.resolve();
}
