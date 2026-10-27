export { GitCli, GitError, parseGitVersion } from './git.ts';
export type { GitCliOptions, GitResult, GitRunOptions } from './git.ts';
export {
  SAVE_REF_PREFIX,
  WORKTREE_EXCLUDES,
  WorkspaceManager,
  WorktreeResetError,
} from './workspace-manager.ts';
export type {
  CreateWorktreeInput,
  MergeCheck,
  NameStatus,
  StatusSnapshot,
  WorkspaceManagerOptions,
} from './workspace-manager.ts';
