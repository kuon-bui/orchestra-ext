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

/**
 * The SEA inside a VSIX is a copy of the Node that runs the build, so a VSIX can only be built for the host it is
 * built on. A different `--target` is refused unless `allowCross` (never needed in CI: every target has its own
 * native runner).
 */
export function assertHostTarget(target, { platform = process.platform, arch = process.arch, allowCross = false } = {}) {
  const host = `${platform}-${arch}`;
  if (target === host || allowCross) return;
  throw new Error(
    `package-vsix: --target ${target} does not match this machine (${host}). The bundled core is built from this ` +
      `machine's Node, so build each target on its own platform (or pass --allow-cross if you really mean it).`,
  );
}
