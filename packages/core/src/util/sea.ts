import { isSea } from 'node:sea';

/**
 * True when this process is the single executable (`orchestra-core(.exe)`): `process.execPath` is then
 * the core binary, not `node`, and there is no `node_modules` next to the code.
 */
export function isSeaBinary(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}
