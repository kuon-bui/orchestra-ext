CREATE TABLE tasks (
  id TEXT PRIMARY KEY,                 -- ULID
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  state TEXT NOT NULL,                 -- mục 7
  mode TEXT NOT NULL,                  -- auto | step
  base_commit TEXT NOT NULL,           -- commit gốc lúc tạo task
  integration_branch TEXT NOT NULL,    -- orchestra/<id>
  scope_json TEXT,                     -- thư mục được phép sửa
  budget_json TEXT,                    -- giới hạn token, chi phí, thời gian
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  client_request_id TEXT               -- idempotency key of task.create (spec §13)
);

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL,
  author_agent TEXT NOT NULL,
  body_json TEXT NOT NULL,             -- đúng schema plan.v1 (mục 8)
  status TEXT NOT NULL,                -- proposed | approved | superseded
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, version)
);

CREATE TABLE subtasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  key TEXT NOT NULL,                   -- "S1", "S2" theo kế hoạch
  title TEXT NOT NULL,
  spec_json TEXT NOT NULL,             -- mô tả, vùng file, tiêu chí hoàn thành
  state TEXT NOT NULL,                 -- mục 7
  assigned_agent TEXT,
  branch TEXT,                         -- orchestra/<task>/<key>
  worktree_path TEXT,
  review_round INTEGER NOT NULL DEFAULT 0,
  head_commit TEXT
);

CREATE TABLE subtask_deps (
  subtask_id TEXT NOT NULL REFERENCES subtasks(id),
  depends_on TEXT NOT NULL REFERENCES subtasks(id),
  PRIMARY KEY (subtask_id, depends_on)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  subtask_id TEXT REFERENCES subtasks(id),
  kind TEXT NOT NULL,                  -- plan | implement | review | fix | integrate_fix
  agent_id TEXT NOT NULL,
  session_id TEXT,
  pid INTEGER,                         -- PID tiến trình agent, dùng dọn tiến trình mồ côi
  state TEXT NOT NULL,                 -- queued | starting | running | succeeded | failed | cancelled | timed_out
  stop_reason TEXT,
  final_text TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  subtask_id TEXT NOT NULL REFERENCES subtasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  round INTEGER NOT NULL,
  verdict TEXT NOT NULL,               -- approve | request_changes | reject
  body_json TEXT NOT NULL              -- đúng schema review.v1 (mục 8)
);

CREATE TABLE permission_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  tool TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  decision TEXT,                       -- allow_once | allow_always | reject
  decided_by TEXT,                     -- policy | user | timeout
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  run_id TEXT,
  type TEXT NOT NULL,                  -- ví dụ subtask.state_changed, agent.event
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX idx_events_task ON events (task_id, seq);

CREATE UNIQUE INDEX idx_tasks_client_request_id ON tasks (client_request_id);
