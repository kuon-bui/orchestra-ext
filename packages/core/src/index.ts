import { PROTOCOL_VERSION } from '@orchestra/protocol';

export const CORE_VERSION = '0.2.0'; // x-release-please-version
export { PROTOCOL_VERSION };
export * from './config/index.ts';
export * from './rpc/index.ts';
export { isAlive, killTree, killOrphanedGroup } from './util/process-tree.ts';
export { orchestraHome, repoHash, repoDataDir, normalizeRepoPath } from './util/paths.ts';


