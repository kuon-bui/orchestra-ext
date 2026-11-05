-- Models requested, actual, and source for runs; and model pins for tasks.
ALTER TABLE runs ADD COLUMN model TEXT;
ALTER TABLE runs ADD COLUMN model_requested TEXT;
ALTER TABLE runs ADD COLUMN model_source TEXT;
ALTER TABLE tasks ADD COLUMN models_json TEXT;
