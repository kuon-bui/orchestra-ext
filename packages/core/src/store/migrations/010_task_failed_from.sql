-- State a failed task returns to on continue (P4 spec §5.3) and why it failed; null whenever the task is not failed.
ALTER TABLE tasks ADD COLUMN failed_from TEXT;
ALTER TABLE tasks ADD COLUMN failed_reason TEXT;
