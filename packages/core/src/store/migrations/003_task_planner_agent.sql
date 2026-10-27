-- Agent the user chose to plan the task, overriding config roles.planner; null means "use the config".
ALTER TABLE tasks ADD COLUMN planner_agent TEXT;
