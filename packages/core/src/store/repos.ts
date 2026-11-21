import type { PlanRecord, ReviewRecord, RunRecord, SubtaskRecord, TaskRecord } from '@orchestra/protocol';
import type { SQLInputValue } from 'node:sqlite';
import type { Db } from './db.ts';

// Row access only: no state-machine rules live here (TaskService owns them).

type Field = { col: string; json?: boolean };
type Fields<T> = Record<keyof T & string, Field>;
type Patch<T> = { [K in keyof Omit<T, 'id'>]?: T[K] | null };
type Row = Record<string, unknown>;

// `progress` is computed when a task is read, never stored.
export type TaskRow = Omit<TaskRecord, 'progress'> & {
  clientRequestId?: string;
  pausedFrom?: TaskRecord['state'];
};
export type RunRow = RunRecord & { pid?: number };
export type SubtaskRow = Omit<SubtaskRecord, 'dependsOn'>;
export type PermissionRequestRecord = {
  id: string;
  runId: string;
  tool: string;
  detail: unknown;
  decision?: 'allow_once' | 'allow_always' | 'reject';
  decidedBy?: 'policy' | 'user' | 'timeout';
  decidedByKind?: 'cli' | 'ide' | 'probe' | null;
  decidedByName?: string | null;
  createdAt: number;
  decidedAt?: number;
};

const plain = (col: string): Field => ({ col });
const json = (col: string): Field => ({ col, json: true });

const TASK_FIELDS: Fields<TaskRow> = {
  id: plain('id'),
  title: plain('title'),
  description: plain('description'),
  state: plain('state'),
  mode: plain('mode'),
  baseCommit: plain('base_commit'),
  integrationBranch: plain('integration_branch'),
  scope: json('scope_json'),
  budget: json('budget_json'),
  createdAt: plain('created_at'),
  updatedAt: plain('updated_at'),
  clientRequestId: plain('client_request_id'),
  pausedFrom: plain('paused_from'),
  failedFrom: plain('failed_from'),
  failedReason: plain('failed_reason'),
  plannerAgent: plain('planner_agent'),
  integration: json('integration_json'),
  models: json('models_json'),
  createdByKind: plain('created_by_kind'),
  createdByName: plain('created_by_name'),
};

const PLAN_FIELDS: Fields<PlanRecord> = {
  id: plain('id'),
  taskId: plain('task_id'),
  version: plain('version'),
  authorAgent: plain('author_agent'),
  body: json('body_json'),
  status: plain('status'),
  createdAt: plain('created_at'),
  approvedByKind: plain('approved_by_kind'),
  approvedByName: plain('approved_by_name'),
};

const SUBTASK_FIELDS: Fields<SubtaskRow> = {
  id: plain('id'),
  taskId: plain('task_id'),
  planId: plain('plan_id'),
  key: plain('key'),
  title: plain('title'),
  spec: json('spec_json'),
  state: plain('state'),
  assignedAgent: plain('assigned_agent'),
  branch: plain('branch'),
  worktreePath: plain('worktree_path'),
  reviewRound: plain('review_round'),
  headCommit: plain('head_commit'),
  baseCommit: plain('base_commit'),
  report: json('report_json'),
};

const RUN_FIELDS: Fields<RunRow> = {
  id: plain('id'),
  taskId: plain('task_id'),
  subtaskId: plain('subtask_id'),
  kind: plain('kind'),
  agentId: plain('agent_id'),
  sessionId: plain('session_id'),
  pid: plain('pid'),
  state: plain('state'),
  model: plain('model'),
  modelRequested: plain('model_requested'),
  modelSource: plain('model_source'),
  stopReason: plain('stop_reason'),
  finalText: plain('final_text'),
  inputTokens: plain('input_tokens'),
  outputTokens: plain('output_tokens'),
  costUsd: plain('cost_usd'),
  startedAt: plain('started_at'),
  endedAt: plain('ended_at'),
};

const REVIEW_FIELDS: Fields<ReviewRecord> = {
  id: plain('id'),
  subtaskId: plain('subtask_id'),
  runId: plain('run_id'),
  round: plain('round'),
  verdict: plain('verdict'),
  body: json('body_json'),
};

const PERMISSION_FIELDS: Fields<PermissionRequestRecord> = {
  id: plain('id'),
  runId: plain('run_id'),
  tool: plain('tool'),
  detail: json('detail_json'),
  decision: plain('decision'),
  decidedBy: plain('decided_by'),
  decidedByKind: plain('decided_by_kind'),
  decidedByName: plain('decided_by_name'),
  createdAt: plain('created_at'),
  decidedAt: plain('decided_at'),
};

function toRecord<T>(fields: Fields<T>, row: Row): T {
  const record: Row = {};
  for (const [key, field] of Object.entries<Field>(fields)) {
    const value = row[field.col];
    if (value === null || value === undefined) continue;
    record[key] = field.json ? JSON.parse(value as string) : value;
  }
  return record as T;
}

function toParam(field: Field, value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  return (field.json ? JSON.stringify(value) : value) as SQLInputValue;
}

export type Table<T extends { id: string }> = {
  insert(record: T): void;
  get(id: string): T | undefined;
  /** Writes the given fields (`null` clears a nullable column) and returns the stored record. */
  update(id: string, patch: Patch<T>): T | undefined;
};

function createTable<T extends { id: string }>(db: Db, table: string, fields: Fields<T>): Table<T> {
  const { sqlite } = db;
  const entries = Object.entries<Field>(fields);
  const get = (id: string): T | undefined => {
    const row = sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Row | undefined;
    return row ? toRecord(fields, row) : undefined;
  };

  return {
    insert(record) {
      const present = entries.filter(([key]) => (record as Row)[key] !== undefined);
      const cols = present.map(([, f]) => f.col).join(', ');
      const marks = present.map(() => '?').join(', ');
      sqlite
        .prepare(`INSERT INTO ${table} (${cols}) VALUES (${marks})`)
        .run(...present.map(([key, f]) => toParam(f, (record as Row)[key])));
    },

    get,

    update(id, patch) {
      const present = entries.filter(([key]) => key !== 'id' && (patch as Row)[key] !== undefined);
      if (present.length > 0) {
        const sets = present.map(([, f]) => `${f.col} = ?`).join(', ');
        sqlite
          .prepare(`UPDATE ${table} SET ${sets} WHERE id = ?`)
          .run(...present.map(([key, f]) => toParam(f, (patch as Row)[key])), id);
      }
      return get(id);
    },
  };
}

export type TaskRepo = Table<TaskRow> & {
  getByClientRequestId(clientRequestId: string): TaskRow | undefined;
  /** Newest first (ULID order); `before` is an exclusive upper bound on the id (keyset paging). */
  list(filter?: { state?: TaskRecord['state']; limit?: number; before?: string }): TaskRow[];
};
export type PlanRepo = Table<PlanRecord> & { listByTask(taskId: string): PlanRecord[] };
export type SubtaskRepo = {
  insert(record: SubtaskRow): void;
  get(id: string): SubtaskRecord | undefined;
  update(id: string, patch: Patch<SubtaskRow>): SubtaskRecord | undefined;
  /** Separate from insert because a dependency may point at a subtask inserted later in the same plan. */
  addDependency(subtaskId: string, dependsOn: string): void;
  listByTask(taskId: string): SubtaskRecord[];
};
export type RunRepo = Table<RunRow> & { listByTask(taskId: string): RunRow[] };
export type ReviewRepo = Table<ReviewRecord> & { listByTask(taskId: string): ReviewRecord[] };
export type PermissionRepo = Table<PermissionRequestRecord> & {
  listByTask(taskId: string): PermissionRequestRecord[];
};

export type Repos = {
  tasks: TaskRepo;
  plans: PlanRepo;
  subtasks: SubtaskRepo;
  runs: RunRepo;
  reviews: ReviewRepo;
  permissions: PermissionRepo;
};

export function createRepos(db: Db): Repos {
  const { sqlite } = db;
  const all = <T>(fields: Fields<T>, sql: string, ...params: SQLInputValue[]): T[] =>
    (sqlite.prepare(sql).all(...params) as Row[]).map((row) => toRecord(fields, row));

  const tasks: TaskRepo = {
    ...createTable(db, 'tasks', TASK_FIELDS),
    getByClientRequestId(clientRequestId) {
      return all(TASK_FIELDS, 'SELECT * FROM tasks WHERE client_request_id = ?', clientRequestId)[0];
    },
    list(filter = {}) {
      return all(
        TASK_FIELDS,
        'SELECT * FROM tasks WHERE (? IS NULL OR state = ?) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?',
        filter.state ?? null,
        filter.state ?? null,
        filter.before ?? null,
        filter.before ?? null,
        filter.limit ?? -1,
      );
    },
  };

  const plans: PlanRepo = {
    ...createTable(db, 'plans', PLAN_FIELDS),
    listByTask: (taskId) =>
      all(PLAN_FIELDS, 'SELECT * FROM plans WHERE task_id = ? ORDER BY version', taskId),
  };

  const subtaskTable = createTable(db, 'subtasks', SUBTASK_FIELDS);
  const dependenciesOf = (subtaskId: string): string[] =>
    (
      sqlite
        .prepare('SELECT depends_on FROM subtask_deps WHERE subtask_id = ? ORDER BY depends_on')
        .all(subtaskId) as { depends_on: string }[]
    ).map((r) => r.depends_on);
  const withDeps = (row: SubtaskRow | undefined): SubtaskRecord | undefined =>
    row && { ...row, dependsOn: dependenciesOf(row.id) };

  const subtasks: SubtaskRepo = {
    insert: subtaskTable.insert,
    get: (id) => withDeps(subtaskTable.get(id)),
    update: (id, patch) => withDeps(subtaskTable.update(id, patch)),
    addDependency(subtaskId, dependsOn) {
      sqlite
        .prepare('INSERT INTO subtask_deps (subtask_id, depends_on) VALUES (?, ?)')
        .run(subtaskId, dependsOn);
    },
    listByTask: (taskId) =>
      all(SUBTASK_FIELDS, 'SELECT * FROM subtasks WHERE task_id = ? ORDER BY id', taskId).map(
        (row) => withDeps(row) as SubtaskRecord,
      ),
  };

  const runs: RunRepo = {
    ...createTable(db, 'runs', RUN_FIELDS),
    listByTask: (taskId) => all(RUN_FIELDS, 'SELECT * FROM runs WHERE task_id = ? ORDER BY id', taskId),
  };

  const reviews: ReviewRepo = {
    ...createTable(db, 'reviews', REVIEW_FIELDS),
    listByTask: (taskId) =>
      all(
        REVIEW_FIELDS,
        `SELECT reviews.* FROM reviews JOIN subtasks ON subtasks.id = reviews.subtask_id
         WHERE subtasks.task_id = ? ORDER BY reviews.id`,
        taskId,
      ),
  };

  const permissions: PermissionRepo = {
    ...createTable(db, 'permission_requests', PERMISSION_FIELDS),
    listByTask: (taskId) =>
      all(
        PERMISSION_FIELDS,
        `SELECT permission_requests.* FROM permission_requests JOIN runs ON runs.id = permission_requests.run_id
         WHERE runs.task_id = ? ORDER BY permission_requests.id`,
        taskId,
      ),
  };

  return { tasks, plans, subtasks, runs, reviews, permissions };
}
