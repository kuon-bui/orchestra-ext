-- How the task's last integration ended when verification failed or was blocked (TaskRecord.integration).
ALTER TABLE tasks ADD COLUMN integration_json TEXT;
