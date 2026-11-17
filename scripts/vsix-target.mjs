export const SUPPORTED_TARGETS = [
  'win32-x64',
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
];

export function vsixTarget(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  if (SUPPORTED_TARGETS.includes(target)) {
    return target;
  }
  throw new Error(
    `Unsupported target platform/arch: ${platform}-${arch}. Supported targets: ${SUPPORTED_TARGETS.join(', ')}`,
  );
}
