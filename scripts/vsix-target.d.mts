export const SUPPORTED_TARGETS: readonly string[];
export function vsixTarget(
  platform?: string,
  arch?: string,
): 'win32-x64' | 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';
export function assertHostTarget(
  target: string,
  options?: { platform?: string; arch?: string; allowCross?: boolean },
): void;
