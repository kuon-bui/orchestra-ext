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

export interface ProcessInfo {
  cmdline: string;
  startedAtMs: number;
}

/**
 * Best-effort process info (cmdline and start time) for `pid`.
 * Returns undefined when unavailable.
 * Windows: PowerShell Get-CimInstance Win32_Process.
 * Linux: /proc/<pid>/cmdline + /proc/<pid>/stat starttime.
 * macOS/other: ps -o lstart= -o command= -p <pid>.
 */
export function getProcessInfo(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): ProcessInfo | undefined {
  try {
    if (platform === 'win32') {
      const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object CommandLine,@{n="Start";e={$_.CreationDate.ToUniversalTime().ToString("o")}} | ConvertTo-Json -Compress`;
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      ).trim();
      if (!out) return undefined;
      const parsed = JSON.parse(out);
      const startMs = parsed.Start ? Date.parse(parsed.Start) : NaN;
      if (Number.isNaN(startMs)) return undefined;
      return {
        cmdline: parsed.CommandLine ?? '',
        startedAtMs: startMs,
      };
    }

    if (platform === 'linux') {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const lastParen = stat.lastIndexOf(')');
      if (lastParen === -1) return undefined;
      const rest = stat.slice(lastParen + 1).trim().split(/\s+/);
      if (rest.length <= 19 || !rest[19]) return undefined;
      const starttimeTicks = Number.parseInt(rest[19], 10);
      let btimeSec = 0;
      try {
        const procStat = readFileSync('/proc/stat', 'utf8');
        const m = /^btime\s+(\d+)/m.exec(procStat);
        if (m?.[1]) btimeSec = Number.parseInt(m[1], 10);
      } catch {
        // ignore
      }
      const startedAtMs = btimeSec > 0 ? btimeSec * 1000 + Math.round((starttimeTicks / 100) * 1000) : 0;
      return {
        cmdline,
        startedAtMs,
      };
    }

    // macOS and other Unix
    const out = execFileSync('ps', ['-o', 'lstart=', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    }).trim();
    if (!out) return undefined;
    const parts = out.split(/\s+/);
    if (parts.length < 5) return undefined;
    const dateStr = parts.slice(0, 5).join(' ');
    const startedAtMs = Date.parse(dateStr);
    const cmdline = parts.slice(5).join(' ');
    if (Number.isNaN(startedAtMs)) return undefined;
    return { cmdline, startedAtMs };
  } catch {
    return undefined;
  }
}

/**
 * Best-effort cmdline for `pid`. Empty string when unavailable.
 */
export function readProcessCmdline(pid: number, platform: NodeJS.Platform = process.platform): string {
  const info = getProcessInfo(pid, platform);
  return info?.cmdline ?? '';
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
 * Verifies that an orphaned run's recorded PID still matches the original process by creation time.
 * Kill only when start time is within 30s of recorded started_at.
 */
export function defaultVerifyRunProcess(
  run: { id: string; pid: number | null; started_at?: number | null },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (run.pid === null) return false;
  const info = getProcessInfo(run.pid, platform);
  if (!info) return false;
  if (!run.started_at) return false;
  return Math.abs(info.startedAtMs - run.started_at) <= 30_000;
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
