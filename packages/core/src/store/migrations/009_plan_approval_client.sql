-- Plan approval provenance: which client approved a plan (NULL when the planner auto-approves).
ALTER TABLE plans ADD COLUMN approved_by_kind TEXT;
ALTER TABLE plans ADD COLUMN approved_by_name TEXT;
