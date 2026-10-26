# Orchestra — Implementation Plan P0–P1 (task level)

Spec: `docs/spec.md` (binding). Global constraints: `docs/conventions.md` (binding). Roadmap overview (Vietnamese): `docs/roadmap.md`.
Scope of this plan: phases P0 (foundation) and P1 (command-line core), ending at gate G1. P2–P4 are out of scope here.

Section references like "§5" point to `docs/spec.md`.

---

## Task 1: P0.1 Monorepo scaffold

**Goal:** an empty but fully wired pnpm/TypeScript/Vitest/ESLint monorepo that passes `pnpm typecheck && pnpm test && pnpm lint` on Windows.

Create:
- `package.json` (private, `packageManager: pnpm@11.18.0`, `engines.node: ">=24"`, scripts `typecheck`, `test`, `lint`, `format`), `pnpm-workspace.yaml` (`packages/*`, `e2e`), `.gitignore` (node_modules, dist, coverage, `.superpowers/`, `*.log`), `.gitattributes` (`* text=auto eol=lf`), `.editorconfig`, `.prettierrc.json`, `eslint.config.js`, `tsconfig.base.json` exactly per `docs/conventions.md`, root `tsconfig.json` referencing packages, `vitest.config.ts` with `test.projects`.
- Packages with `package.json`, `tsconfig.json`, `src/index.ts`: `packages/protocol` (`@orchestra/protocol`), `packages/core` (`@orchestra/core`), `packages/mock-agent` (`@orchestra/mock-agent`), plus `e2e/package.json` (`@orchestra/e2e`, private).
- One trivial test per package proving cross-package imports work without a build (core imports a constant from `@orchestra/protocol`).
- A smoke check that Node can execute TypeScript directly: `node packages/core/src/index.ts` exits 0 (add a root script `pnpm core` → `node packages/core/src/cli/main.ts` once that file exists; for now a placeholder `main.ts` that prints the version as JSON).
- `.github/workflows/ci.yml`: matrix `ubuntu-latest`, `macos-latest`, `windows-latest`; Node 24; pnpm install --frozen-lockfile; typecheck; lint; test. (It cannot run locally; just keep it valid YAML.)
- `README.md` (short: what this is, dev commands).

Done when: the three root commands pass locally; `pnpm install` produces a lockfile; committed.

---

## Task 2: P0.2 `@orchestra/protocol` — types, schemas, validators, errors

**Goal:** the single source of truth for every contract in §5, §8, §9, §12.

Files under `packages/protocol/src/`:
- `agent.ts`: `AgentEvent` union, `AgentCapabilities`, `HealthStatus`, `SessionOptions`, `PromptInput`, `PermissionOption`, `McpServerConfig` — copy the shapes in §5 "Interface" verbatim; define the missing helper types minimally (`PromptInput = { text: string }`; `PermissionOption = { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }`; `HealthStatus = { ready: boolean; installed: boolean; authenticated: boolean | 'unknown'; version?: string; detail?: string; hint?: string }`).
  The `AgentAdapter` and `AgentSession` interfaces live in core (they carry Node types such as `AbortSignal` usage), not here.
- `states.ts`: `TaskState` (`draft | planning | awaiting_plan_approval | running | integrating | awaiting_user_review | completed | paused | cancelled | failed`), `SubtaskState` (`pending | ready | in_progress | in_review | changes_requested | approved | merged | blocked | skipped | cancelled | failed`), `RunState` (§6 runs.state), `RunKind` (`plan | implement | review | fix | integrate_fix`), `TaskMode` (`auto | step`), `ReviewDecision` (`merge | keep_branch | request_changes | reject`). Export each as an `as const` array plus the union type.
- `schemas/plan.v1.json`, `schemas/report.v1.json`, `schemas/review.v1.json` — verbatim from §8. `schemas/config.v1.json` — written from §12 (example + field table; `additionalProperties: false` at top level; agents map with `transport` enum `acp|headless`, `output` enum `json|stream-json|text`; `permissions.defaultMode` enum `ask|allow_listed|read_only`; `permissions.network` enum `ask|allow|deny`; `git.defaultOnApprove` enum `keep_branch|merge`).
- `types.ts`: TS types `PlanV1`, `ReportV1`, `ReviewV1`, `ConfigV1` matching the schemas (hand-written; a test asserts that the example objects from the spec type-check AND validate).
- `validate.ts`: ajv (2020-12 or draft-07, whatever matches the `$id` style; formats not needed) compiled validators `validatePlan`, `validateReport`, `validateReview`, `validateConfig` returning `{ ok: true, value } | { ok: false, errors: string[] }` with human-readable error strings (`/subtasks/0/key must match pattern "^S[0-9]+$"`). Import JSON with `import x from './schemas/plan.v1.json' with { type: 'json' }`.
- `rpc.ts`: method names and param/result types for every method in §9 "Method" table (include `clientRequestId?` on `task.create`, and `ui.reveal`); `EVENT_TYPES` list from §9 "Notification" table; `CoreEvent = { seq: number; taskId: string | null; runId?: string; type: EventType; ts: number; payload: unknown }`; `PROTOCOL_VERSION = 1`.
- `errors.ts`: `ErrorCodes` (`Unauthorized: -32001` … `NoIdeClient: -32007` per §9 "Mã lỗi"), `OrchestraError extends Error { code; data? }`.
- `index.ts` re-exports everything.

Tests: for each schema, the spec example is valid; at least 3 invalid fixtures each (missing required, bad enum, bad pattern / too many subtasks); `validateConfig` accepts the full §12 example.

---

## Task 3: P0.3 Store — SQLite, migrations, EventStore

**Goal:** durable state per §6 with the "write state + event in one transaction" primitive.

Files under `packages/core/src/`:
- `util/paths.ts`: `orchestraHome()`, `repoHash(repoPath)`, `repoDataDir(repoPath)` (creates with 0o700), following `docs/conventions.md`.
- `util/ids.ts`: `newId()` (ULID).
- `store/db.ts`: `openDb(file)` using `node:sqlite` `DatabaseSync`; sets `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`; `transaction<T>(fn: () => T): T` (BEGIN IMMEDIATE / COMMIT / ROLLBACK, re-entrant via savepoints or by refusing nesting — pick one and test it).
- `store/migrations/001_init.sql`: the full §6 schema verbatim (including `runs.pid`), plus `CREATE UNIQUE INDEX` on `tasks(client_request_id)` — add column `client_request_id TEXT` to `tasks` (spec §13 last paragraph). Record that addition in `docs/decisions.md`.
- `store/migrate.ts`: reads numbered `.sql` files in order, applies those above `PRAGMA user_version` inside a transaction, sets `user_version`.
- `store/event-store.ts`: `append(e: Omit<CoreEvent,'seq'>): CoreEvent` (must be called inside a transaction by callers that also change state; it does not open its own), `since(seq: number, taskId?: string, limit?: number): CoreEvent[]`, `lastSeq()`.
- `store/repos.ts`: thin typed row access helpers for `tasks`, `plans`, `subtasks`, `subtask_deps`, `runs`, `reviews`, `permission_requests` (insert/get/update by id, list by task). JSON columns are (de)serialised here. Keep them dumb: no state-machine logic.
- `store/index.ts`: `openStore(repoPath)` → `{ db, events, tasks, plans, subtasks, runs, reviews, permissions, close() }` with db file at `repoDataDir/orchestra.db`.

Tests (all with `ORCHESTRA_HOME` in a temp dir): migrate from empty DB sets `user_version=1` and is idempotent; a transaction that throws rolls back both a state update and an event append; `since()` returns events strictly after `seq`, filtered by task; repo hash is stable for different spellings of the same path (trailing slash, `..` segment, drive-letter case on Windows).

---

## Task 4: P0.4 Transcript writer, secret redaction, logger

Files under `packages/core/src/`:
- `util/redact.ts`: `redactSecrets(text: string): string` masking common key patterns (Anthropic `sk-ant-…`, OpenAI `sk-…`/`sk-proj-…`, GitHub `ghp_`/`gho_`/`github_pat_`, AWS `AKIA…`, Google `AIza…`, Slack `xox[abprs]-…`, generic `Bearer <token>`, PEM private key blocks) → `[REDACTED:<kind>]`.
- `store/transcript.ts`: `TranscriptWriter` for `repoDataDir/transcripts/<runId>.jsonl`; `write(record: { ts; dir: 'in' | 'out' | 'event'; data: unknown })` serialises → redacts → appends a line; buffered with explicit `flush()`/`close()`; `readTranscript(runId, offset, limit)` for `transcript.get` later.
- `util/log.ts`: minimal JSON-lines logger (`log.info(msg, fields)`, levels debug/info/warn/error) writing to `<home>/logs/core-YYYY-MM-DD.log`; `taskId`/`runId`/`agentId` passed as fields; keep 7 days (delete older files at open). Also `createTestLogger()` capturing lines in memory.

Tests: each secret pattern is redacted, ordinary text untouched; transcript lines are valid JSON and redacted; log rotation deletes files older than 7 days (use injected clock).

---

## Task 5: P0.5 GitCli + WorkspaceManager

**Goal:** all git operations the orchestrator needs (§8 steps, §13 git lock handling), safe on Windows.

Files under `packages/core/src/workspace/`:
- `git.ts`: `GitCli` running `git` via `execFile` with arg arrays, `cwd`, env `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`; returns `{ stdout, stderr, code }`; throws `GitError` with stderr on non-zero unless `allowFail`. Retries up to 5 times with 1 s delay (injectable) when stderr mentions `index.lock` / `Unable to create '.*\.lock'`. `gitVersion()` and `assertSupported()` (requires `merge-tree --write-tree`, i.e. git >= 2.38).
- `workspace-manager.ts` (`WorkspaceManager`, constructed with `repoPath`, `dataDir`):
  - `headCommit()`, `createBranch(name, at)`, `branchExists`.
  - `createWorktree({ taskId, key, branch, startPoint }) → absPath` at `dataDir/worktrees/<taskId>/<key>/` (key `plan`/`integration` allowed), creating the branch if missing; adds `ORCHESTRA_TASK.md` and `ORCHESTRA_RESULT.json` to the **worktree's** exclude file (`git rev-parse --git-path info/exclude` inside the worktree).
  - `commitAll(worktree, message) → sha | null` (`git add -A` then commit; null when nothing changed; uses author `Orchestra <orchestra@localhost>` via `-c user.name/-c user.email` so it never depends on user config).
  - `diff(baseRef, headRef, { cwd? }) → string` and `diffNameStatus(baseRef, headRef) → { path, status }[]`.
  - `checkMerge(targetBranch, sourceBranch) → { clean: true; tree: string } | { clean: false; conflicts: string[] }` via `git merge-tree --write-tree --name-only`.
  - `mergeNoFf(worktree, sourceBranch, message)`.
  - `readFileAtRef(ref, path) → string` (`git show ref:path`).
  - `removeWorktree(path, { force })`, `pruneWorktrees()`, `deleteBranch(name)`.
  - `stashUncommitted(worktree, message)` (used after agent crash, §13).
  - `mainRepoUnchanged(snapshotBefore)` helpers: `statusSnapshot()` returns `git status --porcelain=v1 -z` + HEAD of the main repo, compared after each run (§13 "sau mỗi run kiểm tra repo chính không bị đổi").
- `test/helpers/temp-repo.ts` (in core): creates a temp repo with config (`user.*`, `core.autocrlf=false`), an initial commit, returns path + cleanup.

Tests on temp repos: worktree create/commit/diff/remove; excluded files never committed; clean merge and conflicting merge detection; `mergeNoFf` creates a merge commit; index.lock retry (create a stale lock, remove it after 1 retry via injected sleep); paths with spaces work on Windows; status snapshot detects a modification of the main repo.

---

## Task 6: P0.6 mock-agent (scripted ACP agent)

**Goal:** a deterministic ACP agent used by every core test from here on (§14).

`packages/mock-agent/`:
- Implements the **agent side** of ACP v1 with the pinned `@agentclientprotocol/sdk` (same version core will use). Entry `src/main.ts`, runnable as `node packages/mock-agent/src/main.ts`; core tests spawn it with `process.execPath` + that path.
- Scenario file path from env `ORCHESTRA_MOCK_SCENARIO` (JSON). A scenario is a list of steps executed on each `session/prompt` (support `prompts: Step[][]` = one step list per successive prompt in the same process, so fix rounds can differ):
  - `{ "say": "text", "channel"?: "answer"|"thought" }` → `session/update` agent message chunk
  - `{ "tool": { "title", "status" } }` → tool_call / tool_call_update
  - `{ "writeFile": { "path", "content", "via": "acp" | "direct" } }` → via ACP `fs/write_text_file` (client-served) or direct `fs.writeFileSync` relative to session cwd
  - `{ "readFile": { "path" } }` → ACP `fs/read_text_file`
  - `{ "terminal": { "command", "args" } }` → ACP `terminal/create` + wait for exit
  - `{ "permission": { "tool", "options"?: [...] } , "onReject"?: "continue"|"stop" }` → `session/request_permission`
  - `{ "usage": { "inputTokens", "outputTokens", "costUsd" } }` → emitted however the SDK version models usage (if v1 has no usage notification, put it in `_meta` of an update and document it)
  - `{ "result": <any JSON> }` → writes `ORCHESTRA_RESULT.json` in cwd; `{ "resultInText": <any JSON> }` → emits it as a fenced ```json block in the final message
  - `{ "sleep": ms }`, `{ "hang": true }` (never respond), `{ "exit": code }` (process.exit mid-prompt), `{ "stop": "end_turn" | "refusal" | "max_tokens" }`
  - `{ "requireAuth": true }` at scenario top level → `initialize` advertises an auth method and `session/new` fails with auth-required until `authenticate` is called (and `authenticate` fails if `"authFails": true`).
- `scenarios/` with ready-made files: `plan-ok.json` (writes a valid plan.v1 with 2 subtasks), `implement-ok.json`, `review-approve.json`, `review-request-changes.json`, `permission.json`, `hang.json`, `crash.json`, `bad-schema.json`.
- Logs every received request to stderr as JSON lines (helps debugging; core captures stderr into the transcript).

Tests: spawn the mock with a raw JSON-RPC client in the test (not core's adapter — that is Task 7) and assert `initialize` → `session/new` → `session/prompt` produces the expected updates and stop reason for `implement-ok.json`; `exit` scenario terminates the process with the given code.

---

## Task 7: P0.7 AcpAdapter

**Goal:** core's ACP client (§5 "AcpAdapter" table) behind the `AgentAdapter` interface.

Files under `packages/core/src/agents/`:
- `types.ts`: `AgentAdapter`, `AgentSession` exactly per §5 "Interface" (types from `@orchestra/protocol`), plus `SessionHooks` passed to `startSession`: `{ onPermission(req): Promise<{ optionId: string } | { cancelled: true }>; onFsRead/onFsWrite policy guard; onTerminal policy guard; onProcess?(pid) }` — the adapter must not decide policy itself; it asks hooks.
- `acp/acp-adapter.ts`: `AcpAdapter({ id, command, args, env })`:
  - Spawns one child process per session (`startSession`), stdio pipes, captures stderr lines into a callback (for transcript), reports `pid` via `onProcess`.
  - `initialize` with `clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true }`; stores `protocolVersion` and agent capabilities; `authenticate` only if required (on failure → throw `OrchestraError(AgentUnavailable, 'not_authenticated')`).
  - `session/new` with `cwd` = absolute worktree path and `mcpServers` (default `[]`); `session/load` support flagged in `capabilities.loadSession`.
  - `prompt(input, signal)` → `AsyncIterable<AgentEvent>`: maps `session/update` kinds (agent message/thought chunks → `message`, tool_call/tool_call_update → `tool_call` with `paths` from locations, plan → `plan`, diff content → `file_edit`), permission requests → `permission_request` event AND awaits `hooks.onPermission`, usage → `usage`, and finally `done` with the stop reason and accumulated `finalText` (answer-channel text). Abort signal → `session/cancel`.
  - Client-side handlers: `fs/read_text_file`, `fs/write_text_file` served by core with `ensureInside(worktree, path)` (realpath of the nearest existing ancestor; reject symlinks pointing outside; reject non-absolute); `terminal/*` implemented with `spawn` in the worktree, output buffered with byte limit, exit status; each call first asks `hooks.onTerminal(command)` and fails the request if denied.
  - Timeouts: `idleTimeoutMs` (no update for N ms) and `hardTimeoutMs`; on expiry send `session/cancel`, wait 10 s (configurable for tests), then kill the process tree; the iterable ends with `done{stopReason:'error'}` and a typed `RunTimeoutError` info (`kind: 'idle' | 'hard'`) so RunManager can mark `timed_out`.
  - Unexpected process exit → iterable throws `AgentCrashedError { exitCode, signal }`.
  - `close()` kills the process tree if still alive.
- `util/process-tree.ts`: `killTree(pid)` per conventions, `isAlive(pid)`.
- `util/path-guard.ts`: `ensureInside(root, p)`.

Tests (all against `@orchestra/mock-agent` scenarios): happy path event sequence; permission round-trip (allow and reject); fs write inside worktree OK, `../outside` and absolute outside path rejected, symlink escape rejected (skip symlink test on Windows if symlink creation is not permitted — detect, don't fail); terminal command executed in worktree; hang → idle timeout → cancel → kill, process gone; crash → `AgentCrashedError`; auth-required scenario (success and failure).

---

## Task 8: P0.8 Minimal PermissionBroker + RunManager

**Goal:** run one agent turn end-to-end with persistence: `runs` row lifecycle, transcript, aggregated events.

Files under `packages/core/src/`:
- `policy/command-match.ts`: `matchesCommand(pattern, commandLine)` glob semantics for patterns like `npm run *`, `git diff *` (use `picomatch` on the normalised command string; `*` spans arguments). `splitCommand` for display.
- `policy/permission-broker.ts` (minimal in P0; full rules in Task 19): `decide({ runMode, tool, command?, paths?, worktree })` → `'allow' | 'deny' | 'ask'`; P0 rules: path outside worktree → deny; command matching default deny list (`git push *`, `rm -rf *`, `curl *`, `wget *`) → deny; `read_only` mode → deny writes/commands; otherwise `'ask'`. `'ask'` is delegated to an injected `asker(request) → Promise<optionId>` (in P0 the CLI asks on stdin; tests inject a stub). Persist each request in `permission_requests` with `decided_by`.
- `orchestrator/run-manager.ts`: `RunManager({ store, registry: Map<agentId, AgentAdapter>, broker, transcripts, logger, clock })`:
  - `start({ taskId, subtaskId?, kind, agentId, cwd, mode, prompt, timeouts }) → { runId, done: Promise<RunOutcome> }`.
  - Inserts `runs` row (`queued` → `starting` → `running` → terminal state), stores `pid`, `session_id`, `stop_reason`, `final_text`, token/cost totals, timestamps.
  - Every `AgentEvent` → transcript line; aggregated `run.output` events appended to the `events` table (coalesce consecutive `message` chunks per 50 ms window into one event; tool_call/terminal/permission/usage events individually) — use a store transaction per flush. Emits each stored event on an in-process `EventBus` (`util/event-bus.ts`, typed `on/off/emit`) after the transaction commits.
  - Maps outcomes: `done end_turn` → `succeeded`; `cancelled` → `cancelled`; timeout → `timed_out`; crash → `failed` (+ `stashUncommitted` is NOT done here — that is the orchestrator's job; RunManager just reports `RunOutcome { state, stopReason, finalText, error? }`).
  - `cancel(runId)`.
  Note: RunManager writes `runs.state` itself — `runs` are not task/subtask state; the "only TaskService writes state" rule in §6 applies to tasks and subtasks. Record this reading in `docs/decisions.md`.

Tests with mock-agent: a run produces `runs` row `succeeded`, transcript file, `run.started`/`run.output`/`run.ended` events with increasing `seq`; message chunks coalesced; permission ask path stores a `permission_requests` row with `decided_by='user'` (stub) and deny-list path with `decided_by='policy'`; timeout → `timed_out`; crash → `failed`.

---

## Task 9: P0.9 AgentRegistry health + `run-once` CLI (real Claude spike)

Files under `packages/core/src/`:
- `agents/registry.ts`: `AgentRegistry` built from a minimal agent config (`{ id, transport: 'acp', command, args?, env?, roles, maxConcurrent }` — full config loading arrives in Task 11; here accept an object). `healthCheck(id)`: resolve command on PATH (Windows `.cmd`/`.exe`), run `initialize` via a short-lived `AcpAdapter` session-less probe (spawn, initialize, kill) with 15 s timeout → `HealthStatus`. Built-in defaults per §5 "Agent mặc định": `claude` → `claude-agent-acp` (from `@agentclientprotocol/claude-agent-acp`), `codex` → `codex-acp` (from `@zed-industries/codex-acp`). Add both adapter packages as **pinned dependencies of core** and resolve their bin from core's `node_modules/.bin` first, then PATH (§5: never `npx …@latest`).
- `cli/main.ts`: subcommand router (`run-once`, `version`; more later). `run-once --repo <path> --agent <id> --prompt <text> [--mode edit|read_only] [--timeout-sec N]`: opens store, creates a throwaway task row (state `running`, title `run-once`), creates worktree branch `orchestra/<taskId>-R1` at HEAD, writes no ORCHESTRA_TASK.md, runs `RunManager` with a stdin-based permission asker, streams a human-readable rendering of events to stdout, commits the worktree with `[orchestra] R1: run-once (<agent>)`, prints a JSON summary (`runId`, `state`, `commit`, `transcript` path, `worktree`).
- `e2e/fixtures/sample-repo/`: tiny Node project (package.json with `test` script using `node --test`, `src/math.js` with `add`, `test/math.test.js`) and `e2e/helpers/make-sample-repo.ts` that copies it to a temp dir and `git init`s it.

Tests: registry health for mock-agent (ready) and for a non-existent command (installed=false with hint); `run-once` against mock-agent scenario `implement-ok.json` on a temp copy of the sample repo produces a commit on `orchestra/<taskId>-R1`, a transcript and events.
(The real-Claude run is the controller's G0 check, not part of the automated tests.)

---

## Task 10: P0.10 Single Executable spike

- `scripts/build-sea.mjs`: esbuild-bundle `packages/core/src/cli/main.ts` (platform node, format cjs or esm as SEA requires; `node:sqlite` external as builtin) → `dist/sea/orchestra-core.js`; generate SEA config + blob; copy `process.execPath` to `dist/sea/orchestra-core(.exe)`; inject with `postject` (pinned devDependency); on Windows skip signature removal step gracefully; on macOS run `codesign --remove-signature` before and ad-hoc sign after.
- The ACP adapter packages cannot be embedded in the blob: decide and document in `docs/decisions.md` how the SEA finds `claude-agent-acp`/`codex-acp` (recommended: ship them as a sibling `node_modules`-style folder next to the binary and spawn them with the binary itself in "node mode", or require them on PATH for the spike). For the spike, PATH resolution is acceptable.
- Root script `pnpm build:sea`.

Done when: on the dev machine (Windows) `dist/sea/orchestra-core.exe version` prints the version and `dist/sea/orchestra-core.exe run-once --repo <temp sample repo> --agent mock …` works with the mock agent (add a hidden `--agent-command` override so the SEA can point at `node packages/mock-agent/src/main.ts`). Record findings (size, node:sqlite OK or not, warnings) in `docs/decisions.md`.

---

## Task 11: P1.1 Configuration

Files under `packages/core/src/config/`:
- `defaults.ts`: the core defaults from §12 field table (agents `claude`, `codex` per §5 table; `agy` omitted until P3).
- `load.ts`: merge order core defaults → `<home>/config.json` → `<repo>/.orchestra/orchestra.config.json` (deep merge objects, arrays replace). Validate each file with `validateConfig` and the merged result too. Return `{ config, errors, sources }`.
- `tighten.ts`: the repo layer may only tighten permissions (§12): `defaultMode` may only move toward stricter (`allow_listed`/`ask` → `read_only`; `allow_listed` → `ask`), `allowCommands` from the repo are intersected with the user layer (repo cannot add), `denyCommands` are unioned, `network` may only go `allow → ask → deny`. Violations are dropped and reported as warnings.
- `trust.ts`: agent `command`+`args`+`env` that come from the repo layer must be trusted: `<home>/trust.json` maps `repoHash → { agentId: sha256(command json) }`; untrusted agents are marked `untrusted` (registry reports not ready with hint "run `orchestra trust`"). Add CLI subcommand `trust --repo <path> [--agent id]` (lists and approves).
- `watch.ts`: `ConfigService` with `get()`, `reload()`, `onChange`; watches both files (debounced 200 ms); on invalid change keeps the last valid config and records the error (exposed later via `config.get`).

Tests: merge precedence; repo tightening rules (each rule); trust hash mismatch after command change; invalid file keeps previous config; full §12 example loads.

---

## Task 12: P1.2 TaskService + state machine

Files under `packages/core/src/orchestrator/`:
- `state-machine.ts`: pure transition tables `TASK_TRANSITIONS: Record<TaskState, TaskState[]>` and `SUBTASK_TRANSITIONS` implementing §7 (text + diagram): task `draft→planning→awaiting_plan_approval→running→integrating→awaiting_user_review→completed`; `integrating→running` (verify failed → integrate_fix), `awaiting_user_review→running` (request changes), `awaiting_user_review→cancelled` (reject), `planning→failed` (plan retries exhausted), every non-terminal → `paused | cancelled | failed`, `paused →` the state it was paused from (store `paused_from` in the event payload; add column `paused_from TEXT` to tasks via migration `002`). Subtask: `pending→ready→in_progress→in_review→approved→merged`, `in_review→changes_requested→in_progress`, `in_review→blocked`, `approved→in_progress` (merge conflict → fix), `in_progress→ready` (core restart / agent unavailable reassignment), `blocked→ready` (user retry) , `* → skipped | cancelled | failed`. Terminal: task `completed|cancelled|failed`, subtask `merged|skipped|cancelled|failed`.
- `task-service.ts`: `TaskService({ store, bus, clock })`:
  - `createTask({ title, description, mode, scope?, budget?, plannerAgent?, clientRequestId? })` — idempotent on `clientRequestId` (returns the existing task); records `base_commit` (= repo HEAD via WorkspaceManager) and `integration_branch = <prefix><taskId>`; creates the branch; state `draft`; event `task.created`.
  - `transitionTask(taskId, to, reason?, payload?)` / `transitionSubtask(subtaskId, to, reason?, payload?)` — validates against tables (throw `OrchestraError(InvalidState)`), updates row + appends `task.state_changed` / `subtask.state_changed` in ONE transaction, then emits on the bus. Per-task async mutex (`util/mutex.ts`) serialises all transitions of a task and its subtasks.
  - `savePlan(taskId, body, authorAgent, baseVersion?)` → new `plans` row version (VersionConflict if `baseVersion` stale), previous proposed → `superseded`; event `plan.proposed`. `approvePlan(taskId, version)` → plan `approved`, materialises `subtasks` + `subtask_deps` from the plan (state `pending`; subtasks with no deps immediately `ready`), task → `running`; event `plan.approved`.
  - Read models: `getTask(taskId)` returning the full aggregate (task, current plan, subtasks with deps, runs, reviews) used by `task.get`; `listTasks({ state?, limit, cursor })`.
  - `markDependentsReady(taskId)`: after a subtask becomes `merged`, every `pending` subtask whose deps are all `merged|skipped` → `ready`.

Tests: exhaustive table test (every allowed pair passes, a sample of disallowed pairs throws); transaction atomicity (inject a failing event append → no state change); concurrent transitions on one task are serialised (fire 50 in parallel, final event seqs consistent); `clientRequestId` idempotency; plan versioning + VersionConflict; approvePlan materialises DAG and readies roots; dependents become ready.

---

## Task 13: P1.3 ContextBuilder, prompts, result extraction

Files under `packages/core/src/orchestrator/`:
- `context-builder.ts`: `buildTaskFile({ task, plan, subtask?, depSummaries, reviewFeedback?, runKind }) → markdown` written as `ORCHESTRA_TASK.md` at the worktree root (§4 "Ngữ cảnh chung"): task description, full plan (summary + subtask table), current subtask (description, `paths` = allowed edit area, acceptance criteria), summaries of dependency subtasks (from their `report.v1`), previous review issues, and the output contract (which schema to write to `ORCHESTRA_RESULT.json`, with the schema inlined).
- `prompts/*.md` + `prompts.ts`: one template per run kind (`plan`, `implement`, `review`, `fix`, `integrate_fix`); each starts with "Read ORCHESTRA_TASK.md", restricts edits to the assigned area (read-only kinds say "do not modify files"), and ends with "write ORCHESTRA_RESULT.json conforming to <schema id>"; `review` includes the diff file path (write the diff to `ORCHESTRA_DIFF.patch`, also excluded from git — extend the exclude list in WorkspaceManager); `integrate_fix` includes the failing command log.
- `result-extractor.ts`: `extractResult(worktree, finalText, schema)` → reads `ORCHESTRA_RESULT.json` if present, else the last fenced/bare JSON object in `finalText`; validates; returns `{ ok, value } | { ok: false, errors, raw }`. Deletes `ORCHESTRA_RESULT.json` after reading so a retry starts clean. `buildCorrectionPrompt(errors)` for the single retry (§8 "Cách agent trả kết quả").

Tests: snapshot of each prompt and of a task file for a 3-subtask plan; extraction from file, from fenced json, from bare trailing object, invalid → errors; correction prompt contains the errors.

---

## Task 14: P1.4 Planner

`packages/core/src/orchestrator/plan-validate.ts`:
- `validatePlanSemantics(plan)` → errors for duplicate keys, unknown `dependsOn`, cycles (report the cycle path); warnings `overlaps: { a, b, paths }[]` for independent subtasks (no path in the DAG between them) whose `paths` globs intersect (two globs intersect if either matches the other's literal prefix or `picomatch` matches a sample — keep it conservative and documented).

`packages/core/src/orchestrator/planner.ts`: `Planner({ taskService, runManager, workspace, contextBuilder, registry, config })`:
- `plan(taskId)`: task `draft → planning`; worktree `key='plan'` at `base_commit` on a detached/throwaway branch `orchestra/<taskId>-plan`; writes task file; runs kind `plan`, mode `read_only`, agent = `plannerAgent ?? config.roles.planner`; extracts `plan.v1` (one correction retry inside the same session if the agent supports a second prompt, else a new run); semantic validation; on failure re-run up to 2 times total (§7) then task → `failed` with reason; on success `savePlan` and task → `awaiting_plan_approval`; in `auto` mode immediately `approvePlan`. Removes the plan worktree afterwards.

Tests with mock-agent scenarios: valid plan → `awaiting_plan_approval` with overlap warnings recorded in the `plan.proposed` payload; bad schema twice then valid → success on 3rd attempt; cyclic plan 3 times → `failed`; auto mode → `running` with root subtasks `ready`.

---

## Task 15: P1.5 AgentRegistry (config-driven) + Scheduler

- Extend `agents/registry.ts`: build adapters from `ConfigService` (only `transport: 'acp'` in P1; `headless` → not ready "unsupported until P3"); keep health cache; `health_changed` events via TaskService-independent `agent.health_changed` events (taskId null); `listAgents()` for `agents.list`; per-agent running-run counters.
- `orchestrator/scheduler.ts`: `Scheduler({ taskService, registry, config, startSubtask })`:
  - `tick(taskId)`: while task is `running` and `runningRuns(task) < maxParallelRuns`: take `ready` subtasks in plan order, pick an implementer: plan `preferredAgent` if healthy and has role `implementer` and below its `maxConcurrent`; else from `roles.implementers` order the healthy agent with the fewest active runs and free capacity. No candidate because all busy → wait; no candidate because none healthy → subtask `blocked` with reason `no_agent`.
  - Calls injected `startSubtask(subtaskId, agentId)` (implemented in Task 16).
  - `pickReviewer(subtask, implementerId)`: from `roles.reviewers`, healthy, has role `reviewer`, ≠ implementer when `requireDifferentReviewer`; prefer a different provider (provider = agent id family; map `claude→anthropic`, `codex→openai`, `agy→google`, custom → its id).
  - Re-entrancy: `tick` is serialised per task and idempotent.

Tests: DAG ordering; global and per-agent concurrency limits respected; least-loaded selection; preferredAgent honoured/ignored; unhealthy-only → blocked; reviewer ≠ implementer and provider preference.

---

## Task 16: P1.6 Engine + implement flow

`packages/core/src/orchestrator/engine.ts`: `Engine` wires modules together and is the only place that sequences the §8 steps. It subscribes to the bus and reacts:
- `task.created` (and `task.start`) → `planner.plan(taskId)`.
- `plan.approved`, `subtask.state_changed→merged/skipped`, `run.ended` → `scheduler.tick(taskId)`.
- `startSubtask(subtaskId, agentId)` (passed to Scheduler): subtask `ready → in_progress`, sets `assigned_agent`; worktree from the **current tip of the integration branch** on branch `orchestra/<taskId>-<key>` (reuse existing worktree on fix rounds); write task file; run kind `implement` (or `fix` when `review_round > 0` or a conflict fix), mode `edit`; on success commit `[orchestra] <key>: <title> (<agent>)`, store `head_commit`, extract `report.v1` (one correction retry; invalid twice → run failed → subtask `failed`... per §13 "Kết quả sai schema"), then subtask → `in_review` and call `reviewEngine.review(subtaskId)` (stub until Task 17: auto-approve).
- Failure handling per §13 table: timeout → `timed_out`, retry once with another implementer; crash → stash uncommitted changes, retry from last commit; rate limit (stop reason/error text matches `rate limit|429|quota`) → wait 30/60/120 s (injectable) then reassign; not authenticated → task `paused` with hint.
- After every run: `workspace.statusSnapshot()` of the main repo equals the snapshot taken at task start — otherwise task `failed` with reason `main_repo_modified`.

Tests (mock-agent): two independent subtasks run in parallel (max 2) and each gets a commit on its own branch; dependent subtask starts only after its dependency is merged (use the Task 17/18 stubs: auto-approve + fake merge in this task's tests); crash → retry succeeds; timeout → retried on the other agent; main-repo modification detected.

---

## Task 17: P1.7 ReviewEngine

`packages/core/src/orchestrator/review-engine.ts`:
- `review(subtaskId)`: reviewer = `scheduler.pickReviewer`; write `ORCHESTRA_DIFF.patch` (`base` = integration tip the worktree started from, `head` = subtask head) and task file with implementer's `report.v1` + acceptance; run kind `review`, mode `read_only`, same worktree; extract `review.v1` (one correction retry); persist `reviews` row with `round`; event `review.completed`.
- Effective verdict (§8): `approve` but any issue `blocker|major` or any `acceptanceCheck.met === false` → `request_changes`.
- `approve` → subtask `approved` → `integrator.mergeSubtask(subtaskId)` (stub until Task 18).
- `request_changes` and `review_round < maxReviewRounds` → subtask `changes_requested`, `review_round++`, then `in_progress` with a `fix` run for the same implementer, prompt includes the issues; after fix → `in_review` again.
- rounds exhausted or `reject` → subtask `blocked` (waits for user `subtask.retry` / `reassign` / `skip`).
- Review run failure (crash/timeout/invalid twice) → try the next eligible reviewer once, else `blocked`.
- Verify after each review run that the worktree has no changes (read_only); if the reviewer modified files, discard them (`git checkout -- . && git clean -fd`) and log a warning.

Tests: approve path; verdict override; one fix round then approve; rounds exhausted → blocked; reject → blocked; reviewer modification discarded.

---

## Task 18: P1.8 Integrator

`packages/core/src/orchestrator/integrator.ts`:
- Integration worktree `key='integration'` on the integration branch (created once per task).
- `mergeSubtask(subtaskId)`: `checkMerge(integrationBranch, subtaskBranch)`; clean → `mergeNoFf` in the integration worktree with message `[orchestra] merge <key>: <title>` → subtask `merged` → `taskService.markDependentsReady` → `scheduler.tick`. Conflict → subtask `approved → in_progress` with a `fix` run asking the implementer to rebase its branch onto the integration branch (prompt lists conflicting files); after the fix run the subtask re-enters review.
- When every subtask is `merged|skipped`: task `running → integrating`; run `verify` commands (`config.verify` or, if empty, the approved plan's `verify`) sequentially in the integration worktree with a timeout (`limits.runHardTimeoutSec`), capturing combined output to a log file under the data dir; event `integration.result` `{ ok, command, exitCode, logPath }`.
  - All pass → task `awaiting_user_review`.
  - Failure and `integrationFixes < maxIntegrationFixes` → task `integrating → running`, run kind `integrate_fix` for an implementer in the integration worktree (mode `edit`) with the failing log tail, commit, then re-verify. Exhausted → task `failed` reason `verify_failed` (spec: user can still review — record a decision if you choose `awaiting_user_review` with a failing flag instead; prefer that, as it keeps the user in control).
  - Verify commands are executed via the PermissionBroker as `policy` decisions only (they come from config/plan the user approved); still subject to `denyCommands`.

Tests on temp repos with mock agents: clean merges of 2 subtasks then verify pass → `awaiting_user_review`; conflicting subtasks → fix run → merged; verify fails once → integrate_fix → pass; verify exhausted → final state per decision.

---

## Task 19: P1.9 PermissionBroker (full) + BudgetTracker

- `policy/permission-broker.ts` full rules (§13 "Chế độ quyền"): evaluation order `denyCommands` → path outside worktree → run mode (`read_only` denies all writes/commands; `allow_listed` allows writes + allowCommands and denies others; `ask` allows writes + allowCommands and asks for others) → `allowCommands` → ask user. Planner/reviewer runs always `read_only`. Network: commands recognised as network access (`curl`, `wget`, `npm install`, `pip install`, `git fetch/pull/clone`, `Invoke-WebRequest`) follow `permissions.network` (`deny` → deny, `ask` → ask, `allow` → continue). `allow_always` answers add the exact command to an in-memory per-task allowlist. User questions: event `permission.requested` → wait for `respond(requestId, optionId)` (RPC later) → `permission.resolved`; unanswered after 120 s (injectable) → reject with `decided_by='timeout'`, run continues.
- `policy/budget-tracker.ts`: consumes `usage` events (RunManager forwards them), updates `runs` token/cost columns and per-task totals; at ≥80% of `taskBudgetUsd` or `taskMaxTokens` emit `budget.warning` once; at ≥100% emit `budget.exceeded` and task → `paused` (not failed, §7); `task.resume` with a raised budget (`budget` param) continues. Also enforce the task wall-clock budget if present in `budget_json`.

Tests: decision table for every mode × command class; network classification; allow_always; timeout rejection; budget thresholds fire once; pause on exceed and resume with a higher budget.

---

## Task 20: P1.10 RpcServer + core.lock + single core per repo

Files under `packages/core/src/rpc/`:
- `lock.ts`: `<repo>/.orchestra/core.lock` JSON `{ port, token, pid, coreVersion, protocolVersion, startedAt }`, mode 0600; acquire with `O_EXCL`-style create; if a lock exists and `pid` is alive and answers `hello` → another core is running (exit with code 3 and print its port); stale → replace. Ensure `.orchestra/core.lock` is git-ignored by writing it to `.git/info/exclude` of the main repo (do not modify the user's `.gitignore`).
- `server.ts`: `ws` server bound to `127.0.0.1`, random port, path `/rpc`; reject upgrade requests with an `Origin` header; JSON-RPC 2.0 framing (batch requests may be rejected); first call must be `hello` with the token (constant-time compare) else close with `Unauthorized`; `protocolVersion` mismatch → error with both versions; methods table from §9 dispatched to services (`TaskService`, `Planner`, `Engine`, `Scheduler`, `RunManager`, `PermissionBroker`, `ConfigService`, `WorkspaceManager`, transcripts); `events.subscribe({ taskId?, sinceSeq? })` → replays `events.since` then streams live events as `event` notifications; `run.output` text events are already coalesced by RunManager, server just forwards; `ui.reveal` → emits `ui.reveal_requested` to IDE clients (clientName not `cli`/`mcp`), `NoIdeClient` if none.
- `serve.ts` + CLI `serve --repo <path>`: opens store, recovery (Task 21 hook point), starts engine + server, writes lock, idle shutdown after 10 min with no clients and no active runs, graceful shutdown on SIGINT/SIGTERM (cancel runs? No — §3: tasks continue when IDE closes; the core only exits when idle).
- `client.ts`: a small typed RPC client (Node `ws`) used by the CLI, orchestra-mcp and tests; `connectOrSpawn(repo)` reads the lock, connects, or spawns `serve` detached and waits for the lock (timeout 10 s).

Tests: unauthorized token closed; Origin rejected; version mismatch error; every method reachable (table-driven smoke with mock agents); `sinceSeq` replay delivers missed events exactly once then live ones; two `connectOrSpawn` calls in parallel end with one core; idle shutdown (injectable timer).

---

## Task 21: P1.11 Recovery, task controls, user decision, cleanup

- `orchestrator/recovery.ts` (runs at `serve` start before accepting clients): runs in `starting|running` → `failed` with `stop_reason='core_restart'`; kill orphan processes by stored `pid` if alive and the process command line still looks like the agent (best-effort; on Windows use `tasklist`/`wmic` alternatives or just `isAlive` + kill); their subtasks `in_progress → ready` (worktree keeps last commit; uncommitted changes are stashed); tasks in `planning` restart planning; `integrating` restarts verify; then `scheduler.tick` for each running task.
- Task controls via TaskService/Engine: `task.pause` (stop scheduling new runs; running runs continue to completion — document), `task.resume`, `task.cancel` (cancel active runs, task `cancelled`, cleanup), `subtask.retry` (`blocked|failed → ready`, optional new agent), `subtask.reassign`, `subtask.skip` (→ `skipped`, dependents may proceed), `run.cancel`.
- `review.decide({ taskId, decision, feedback?, targetBranch? })` only in `awaiting_user_review`:
  - `keep_branch` (default per `git.defaultOnApprove`) → task `completed`, keep `orchestra/<taskId>`.
  - `merge` → merge integration branch into `targetBranch` (default: the branch checked out in the main repo) with `--no-ff` **only if the main repo working tree is clean**, else `InvalidState` with reason; → `completed`.
  - `request_changes` → planner run in "amend" mode producing additional subtasks from `feedback` (new plan version that keeps merged subtasks and adds new ones) → task `running`.
  - `reject` → task `cancelled`.
- Cleanup on terminal task states: remove worktrees, prune, delete `orchestra/<taskId>-*` subtask/plan branches unless `git.keepBranches`, always keep the integration branch for `completed` tasks. `retentionDays` purge of closed tasks' rows/transcripts at core start.

Tests: restart in the middle of an implement run (kill the server in-process, start again) → run `failed(core_restart)`, subtask re-runs and completes; pause/resume; cancel cleans worktrees; each decision path; merge refused with dirty main repo.

---

## Task 22: P1.12 CLI `orchestra run` / `status` / `decide`

`packages/core/src/cli/` (all commands are RPC clients via `connectOrSpawn`, except `serve`, `run-once`, `trust`):
- `run "<description>" [--title] [--mode step|auto] [--planner id] [--scope dir]... [--budget-usd n] [--yes]`: creates task (with `clientRequestId`), subscribes to events, renders a compact live view (task/subtask state changes, one line per tool call / terminal command, permission prompts answered interactively on stdin), shows the plan as a table and asks to approve/edit (`e` opens `$EDITOR` on the plan JSON, then `plan.update`) unless `--yes`/auto; at `awaiting_user_review` prints diff stat (`diff.list`) + subtask/review summaries and asks `keep_branch / merge / request_changes / reject` (default keep_branch). Exit codes: 0 completed, 1 failed, 2 cancelled.
- `status [taskId]`, `decide <taskId> <decision> [--feedback]`, `cancel <taskId>`, `agents` (list + health).
- Rendering in `cli/render.ts` is pure (event → lines) and unit-tested.

Tests: render snapshots; `run --yes --mode auto` against mock agents on a temp sample repo completes and returns 0 (spawned as a child process, non-interactive stdin).

---

## Task 23: P1.13 End-to-end core suite

`e2e/core/*.test.ts` driving a real `serve` process over RPC with 3 mock agents configured (`mock-claude`, `mock-codex`, `mock-reviewer`, each with its own scenario dir) on a temp copy of the sample repo:
1. Happy path: plan (2 independent + 1 dependent subtask) → parallel implement → cross review → merge → verify (`npm test` equivalent `node --test`) → `keep_branch` → main repo untouched, integration branch contains all 3 commits.
2. One review round requests changes, fix, approve.
3. Verify fails once → `integrate_fix` → pass.
4. Merge conflict between two subtasks → fix → merged.
5. Agent hang → timeout → reassigned.
6. Agent crash mid-run → retry.
7. Bad schema twice → run failed → subtask failed/blocked as specified.
8. Core restart mid-task → recovery completes the task.
9. Budget exceeded → paused → resume with higher budget → completes.
Mock agents need scenario selection per run kind and per subtask: extend mock-agent with `ORCHESTRA_MOCK_SCENARIO_DIR` where the scenario file is chosen by reading the `run kind` and subtask key from `ORCHESTRA_TASK.md` front-matter (add a small YAML/JSON front-matter block to the task file in ContextBuilder: `kind`, `taskId`, `subtaskKey`, `round`).

Done when the suite passes on the dev machine (Windows) in under ~3 minutes.

---

## Task 24: P1.14 Codex via ACP

- Ensure `codex` default agent (`@zed-industries/codex-acp`, pinned) health check works: installed/authenticated detection, hint text ("install Codex CLI and run `codex login`").
- Map any Codex-specific session/update shapes not covered by the generic mapping (inspect real transcripts captured by the controller in `e2e/fixtures/transcripts/codex/*.jsonl` if present; otherwise rely on the SDK typings) and add parser unit tests from those fixtures.
- Same for Claude (`e2e/fixtures/transcripts/claude/*.jsonl`).
- Document in `docs/decisions.md` the pinned versions of both adapters.

---

## Task 25: P1.15 orchestra-mcp

`packages/core/src/mcp/`:
- `orchestra-core mcp` subcommand: MCP server over stdio using the pinned `@modelcontextprotocol/sdk`; workspace = `process.cwd()` git root or `--repo`; connects with `connectOrSpawn` and `hello` `clientName: "mcp"`.
- The 11 tools from §11 "Bộ tool MCP" with exactly those names, params and core method mapping; input schemas as in the spec example; `annotations.readOnlyHint: true` on read-only tools; `orchestra_decide` accepts only `keep_branch | request_changes | reject` (no `merge`); tool results are concise text (plus `structuredContent` JSON).
- `orchestra_get_status` text summary format: task state, subtasks (key, state, agent), running runs, cost so far.
- Tests: in-process MCP client (SDK) against the server with a core serving mock agents: list tools (names + readOnlyHint), create task → status → plan → approve → decide keep_branch; `orchestra_decide` with `merge` rejected by schema; `orchestra_open_in_board` → `NoIdeClient` message.
- `docs/usage-mcp.md`: how to register with Claude Code CLI (`claude mcp add orchestra -- node <abs>/packages/core/src/cli/main.ts mcp`) and Codex (`~/.codex/config.toml` snippet).
