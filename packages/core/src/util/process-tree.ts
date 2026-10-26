import { execFile } from 'node:child_process';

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
 * Force-kills `pid` and its descendants. POSIX: the process must have been spawned with
 * `detached: true` so it leads its own process group, which is killed as a whole. Windows:
 * `taskkill /T` walks the parent links, so call this while the root is still alive. Never throws;
 * resolves once the kill has been issued (taskkill has returned).
 */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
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
