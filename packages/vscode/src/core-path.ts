import path from 'node:path';

export type ResolveResult =
  | { ok: true; path: string; /** Set when a configured core was missing and the bundled one is used. */ warning?: string }
  | { ok: false; reason: 'not_found'; tried: string[] };

export type ResolveCorePathOptions = {
  setting?: string;
  extensionPath: string;
  platform: NodeJS.Platform;
  exists: (p: string) => boolean;
};

export function resolveCorePath(opts: ResolveCorePathOptions): ResolveResult {
  const tried: string[] = [];

  if (opts.setting && opts.setting.trim().length > 0) {
    const custom = opts.setting.trim();
    tried.push(custom);
    if (opts.exists(custom)) {
      return { ok: true, path: custom };
    }
  }

  const binaryName = opts.platform === 'win32' ? 'orchestra-core.exe' : 'orchestra-core';
  const bundled = path.join(opts.extensionPath, 'bin', binaryName);
  tried.push(bundled);
  if (opts.exists(bundled)) {
    const custom = tried.length > 1 ? tried[0] : undefined;
    return custom === undefined
      ? { ok: true, path: bundled }
      : { ok: true, path: bundled, warning: `orchestra.corePath "${custom}" does not exist; using the bundled core instead` };
  }

  return { ok: false, reason: 'not_found', tried };
}
