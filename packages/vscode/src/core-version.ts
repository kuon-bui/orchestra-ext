/** Compares x.y.z versions numerically; a pre-release or build suffix is ignored, missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .trim()
      .split(/[-+]/)[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * What to tell the user when the shared core (started by another IDE window, possibly an older bundle) is older
 * than this extension: some RPCs may answer MethodNotFound. Undefined when the core is as new or newer.
 */
export function olderCoreNotice(coreVersion: string, clientVersion: string): string | undefined {
  if (compareVersions(coreVersion, clientVersion) >= 0) return undefined;
  return `Orchestra core v${coreVersion} is older than this extension, some features are unavailable. Close the other IDE windows on this repo (or let the core go idle) and reopen the board to start the newer core.`;
}
