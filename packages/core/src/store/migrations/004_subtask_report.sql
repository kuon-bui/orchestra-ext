-- The implementer's last valid report.v1 for the subtask (JSON); read by reviewers and dependent subtasks.
ALTER TABLE subtasks ADD COLUMN report_json TEXT;
