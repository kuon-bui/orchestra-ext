import path from 'node:path';

export type ResolveResult =
  | { ok: true; path: string }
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
    return { ok: true, path: bundled };
  }

  return { ok: false, reason: 'not_found', tried };
}
