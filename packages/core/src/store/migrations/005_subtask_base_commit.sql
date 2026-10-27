-- The integration-branch tip the subtask's worktree was created from; the base of the diff a reviewer sees.
ALTER TABLE subtasks ADD COLUMN base_commit TEXT;
