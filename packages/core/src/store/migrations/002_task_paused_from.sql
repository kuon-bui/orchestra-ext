-- State a paused task returns to on resume (spec §7); null whenever the task is not paused.
ALTER TABLE tasks ADD COLUMN paused_from TEXT;
