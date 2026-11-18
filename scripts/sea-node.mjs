// `node --build-sea` (used by build-sea.mjs) does not exist in Node 24: the SEA is built with Node 25.9.
/** The Node version the release workflows build the SEA with. */
export const SEA_NODE_VERSION = '25.9.0';

/**
 * Throws a clear error when the running Node has no `--build-sea` (read from its `--help` text), instead of the
 * bare `node: bad option: --build-sea` from deep inside the build.
 */
export function assertBuildSeaSupported(helpText, version) {
  if (/--build-sea\b/.test(helpText)) return;
  throw new Error(
    `build-sea: Node ${version} has no --build-sea. Build the SEA with Node >= 25.9 ` +
      `(the version the release is built with, ${SEA_NODE_VERSION}).`,
  );
}
