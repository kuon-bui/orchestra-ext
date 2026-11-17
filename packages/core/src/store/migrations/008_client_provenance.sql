-- Client provenance: which client created tasks and answered permission requests.
ALTER TABLE tasks ADD COLUMN created_by_kind TEXT;
ALTER TABLE tasks ADD COLUMN created_by_name TEXT;
ALTER TABLE permission_requests ADD COLUMN decided_by_kind TEXT;
ALTER TABLE permission_requests ADD COLUMN decided_by_name TEXT;
