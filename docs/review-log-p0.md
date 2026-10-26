# P0 review log (ledger)

Bản sao sổ tiến độ của quá trình làm P0 (Task 1–10): bảng rà soát trước khi làm, các quyết định (`Ruling:`), điểm chuyển tiếp (`carry →`) và các lỗi nhỏ để dành (`minor (deferred)`). Nguồn gốc: `.superpowers/sdd/plan/progress.md` (thư mục đó bị git bỏ qua).

Spec: docs/spec.md (binding). Constraints: docs/conventions.md. Base commit before Task 1: 1e9a887.

## Pre-flight scan

| Tasks | Shared file / interface | Finding | Ruling |
|---|---|---|---|
| 2 → 3,7,11,13,20 | `@orchestra/protocol` types (CoreEvent, AgentEvent, ConfigV1, schemas, rpc types) | consumers depend on names defined in 2; consistent | — |
| 3 ↔ 12 | migrations (`001` adds `client_request_id`; `002` adds `paused_from`) | consistent, sequential numbering | — |
| 5 ↔ 13 | WorkspaceManager exclude list | 13 adds `ORCHESTRA_DIFF.patch` | ok, 13 edits 5's file |
| 6 ↔ 13 ↔ 23 | task-file front-matter used by mock-agent scenario selection | 23 asks ContextBuilder (13) for front-matter after 13 is done | Ruling: front-matter (`kind`, `taskId`, `subtaskKey`, `round`) is built in Task 13 — avoids reopening 13 later — cost if wrong: trivial |
| 7 ↔ 8 ↔ 19 | `SessionHooks` / PermissionBroker | 8 minimal broker, 19 full in same file | ok |
| 8 vs spec §6 | `runs.state` writer | spec "only TaskService writes state" | Ruling: rule covers task/subtask state; RunManager owns `runs.state` — spec module table gives RunManager the run lifecycle — cost if wrong: move writes behind TaskService later |
| 9 ↔ 10 | `run-once --agent-command` override | 10 adds flag to 9's CLI | ok |
| 9 ↔ 15 | AgentRegistry | 15 extends 9 to config-driven | ok |
| 12 vs spec §7 | subtask `paused` | spec says non-terminal states may go paused/cancelled/failed; plan's subtask states have no `paused` | Ruling: pausing is task-level (stops scheduling); subtasks get cancelled/failed only — cost if wrong: add a state |
| 14 vs spec §7 | plan retry count | "re-run up to 2 times total" ambiguous | Ruling: 1 attempt + at most 2 re-requests (correction prompt counts as one) → 3rd failure = `failed` — matches spec "yêu cầu lại tối đa 2 lần" |
| 16 ↔ 17 ↔ 18 | Engine hooks `reviewEngine.review`, `integrator.mergeSubtask` | 16 uses stubs, 17/18 replace | ok |
| 18 vs spec §7 | verify fixes exhausted | spec silent | Ruling: task → `awaiting_user_review` with `verifyFailed` flag so the user decides — cost if wrong: one transition change |
| 20 ↔ 21 | `serve` recovery hook | 21 plugs into 20 | ok |
| 22, 25 ↔ 20 | RPC client `connectOrSpawn` | defined in 20 | ok |
| each task | self-consistency of files vs tests | checked 1–25; no task tests files it does not create | — |

## Progress
- Task 1: implementer done 04b28bd (concerns: TS 6.0.3 pinned — TS7 breaks typescript-eslint peer; trailer uses implementing model name)
- Task 1: minor (deferred): no tsconfig project references core/mock-agent → protocol (add if TS6307/stale build appears)
- Task 1: minor (deferred): eslint.config uses deprecated tseslint.config(); consider defineConfig
- Task 1: complete (commits 1e9a887..04b28bd, review clean)
- Task 2: implementer done dc23197 (concerns: rpc result shapes minimal reading; config additionalProperties:false everywhere; tests not strictly red-first)
- Task 2: minor (deferred): config.v1 per-agent `required` vs partial layers → carry to Task 11 (validate merged result only)
- Task 2: minor (deferred): config.v1 additionalProperties:false in all nested objects (forward-compat)
- Task 2: minor (deferred): OrchestraError.code typed as 7-literal union; wire errors with other codes need cast
- Task 2: minor (deferred): protocol tsconfig inherits types:["node"]; browser-safety not enforced by typecheck
- Task 2: minor (deferred): ajv compile uses new Function → webview CSP issue in P2 (needs standalone validators or type-only entry)
- Task 2: complete (commits 1ab8176..dc23197, review clean; controller re-ran typecheck/lint/test: 31/31)
- Task 3: implementer done 269aaf6 (global events stored task_id='' read as null; transaction rejects async callbacks; not red-first)
- Task 3: minor (deferred): db.ts sets journal_mode=WAL before busy_timeout (concurrent first open may SQLITE_BUSY)
- Task 3: minor (deferred): db.ts ROLLBACK after auto-rollback errors masks original error (wrap in try/catch)
- Task 3: minor (deferred): refused async callback's promise dropped (possible unhandled rejection)
- Task 3: minor (deferred): store test "under ORCHESTRA_HOME" doesn't assert db file location
- Task 3: minor (deferred): repos Patch<T> allows null for NOT NULL columns
- Task 3: minor (deferred): ORCHESTRA_HOME="" resolves to relative path
- Task 3: carry → Task 20: migrate() reads user_version before lock; concurrent openStore (serve + run-once) must be serialised or migration made BEGIN IMMEDIATE-safe
- Task 3: complete (commits dc23197..269aaf6, review clean)
- Task 4: implementer done 6295c88 (redacts string values via JSON replacer instead of serialised line — recorded in decisions; not red-first)
- Task 4: minor (deferred): readTranscript throws on mid-file corrupt line; reopen after crash appends onto torn fragment
- Task 4: minor (deferred): bufferedBytes counts chars not bytes; failing auto-flush + caller retry duplicates line
- Task 4: minor (deferred): logger serialisation fallback drops bound taskId/runId/agentId
- Task 4: minor (deferred): logger never re-creates deleted logs dir
- Task 4: carry → Task 8: transcript has no timer flush; RunManager must flush periodically / at run end
- Task 4: fix round 1/5 (2 addressed, 0 open — JSON-escape boundary; keys/Buffer/Map redaction; commits 6295c88..1751d3d)
- Task 4: minor (deferred): stringifyRedacted lossy for boxed primitives/Set/ArrayBuffer; toJSON returning this reported circular; colliding redacted keys merge
- Task 4: complete (commits 269aaf6..1751d3d, review clean after 1 fix round)
- Task 5: implementer done 7eff118 (concerns: spec branch-name conflict; shared info/exclude; hooks run; stash race)
- Ruling: integration branch stays `orchestra/<task-id>`; subtask branches `orchestra/<task-id>-<key>`, plan `-plan`, run-once `-R1` — git cannot hold ref `orchestra/T` and `orchestra/T/k` together; keeps user-facing branch name per §8 — cost if wrong: rename pattern in a few call sites (plan.md updated, commit after 7eff118)
- Ruling: Orchestra auto-commits/merges use `--no-verify` — user hooks must not wedge the flow; verify step + final diff review are the checks — cost if wrong: hooks' checks skipped on intermediate orchestra commits (Task 5 fix round must implement)
- Task 5: minor (deferred): stashUncommitted shared refs/stash race — check worktree clean first
- Task 5: minor (deferred): diff/diffNameStatus lack `--` separator after refs
- Task 5: minor (deferred): createBranch/deleteBranch names starting with '-' parsed as options
- Task 5: minor (deferred): exclude-file read swallows all errors; failed exclude leaves worktree behind
- Task 5: minor (deferred): GitCli inherits GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE from env — strip
- Task 5: minor (deferred): no test that core.longpaths omitted off-Windows; statusSnapshot can't see further edits to already-dirty files
- Task 5: fix round 1/5 (2 addressed, 0 open — guarded force-remove; hooks bypass via core.hooksPath; commits 214df3f..c7c47c1)
- Task 5: complete (commits 1751d3d..c7c47c1, review clean after 1 fix round)
- Task 6: implementer done bdfdc4f (usage_update v1 = used/size/cost only; mock emits used=in+out, size=200000)
- Task 6: carry → Task 7/19: ACP v1 usage_update.used/size is context-window occupancy, not cumulative tokens; cost.amount is the reliable budget signal. AgentEvent usage mapping must document this.
- Task 6: minor (deferred): after cancel, execute() keeps running background steps (writeFile/exit may act post-cancel)
- Task 6: minor (deferred): concurrent prompts on one session overwrite abort controller
- Task 6: minor (deferred): no tests for tool step `failed` / terminal non-zero exit
- Task 6: fix round 1/5 (1 addressed, 0 open — raw-client exited on 'close'; commits bdfdc4f..7593f61)
- Task 6: minor (deferred): raw-client has no 'error' listener (spawn failure unhandled; low risk — always spawns process.execPath)
- Task 6: complete (commits 3465ebd..7593f61, review clean after 1 fix round)
- Ruling: AgentEvent `usage` from ACP v1 `usage_update`: costUsd = cost.amount when currency is USD, and it is CUMULATIVE per session (consumers take latest, never sum); `used`/`size` are context occupancy and are NOT mapped to input/outputTokens; tokens only when an agent supplies them (e.g. `_meta`). taskMaxTokens enforcement is best-effort — cost budget is primary — cost if wrong: token budget silently inactive for ACP agents
- Ruling: ACP StopReason `max_turn_requests` maps to AgentEvent stopReason `max_tokens` (limit-reached class) — the §5 union has no such member — cost if wrong: one mapping line
- Task 7: implementer done 54b5b8e (split into acp-session/agent-process/terminals/update-mapper/event-queue/errors/which; not red-first, mutation check instead)
- Ruling: timeout → iterable yields done{error} then throws RunTimeoutError (consumers must not break on done); idle clock pauses while agent waits on core (permission/terminal wait — permission has its own 120 s cap); timeout stands even if end_turn arrives during cancel grace — consistent, simple semantics for RunManager — cost if wrong: RunManager adjustments
- Ruling: terminal env — adapter resolves commands against core's own PATH (never the agent-supplied env) and passes the request env to `hooks.onTerminal`; PermissionBroker (Task 8 minimal, Task 19 full) must treat env overriding PATH/PATHEXT, NODE_OPTIONS, NODE_PATH, GIT_*, LD_*, DYLD_*, PYTHON*, npm_config_*, COMSPEC, SHELL, BASH_ENV, ENV as "ask" even under allow_listed (deny under read_only) — policy lives in the broker, not the adapter — cost if wrong: a dangerous var not in the list slips through allow_listed
- Task 7: carry → Task 8/19: env-sensitive-keys rule above
- Task 7: minor (deferred): path-guard lstat before containment → UNC path triggers SMB (NTLM leak); add lexical UNC/device pre-check
- Task 7: minor (deferred): execFile('taskkill') may search cwd first — use %SystemRoot%\System32\taskkill.exe
- Task 7: minor (deferred): outputByteLimit unbounded — clamp
- Task 7: minor (deferred): terminal output truncation O(limit) per chunk
- Task 7: minor (deferred): fs/read_text_file no size cap
- Task 7: minor (deferred): which() PATHEXT candidates should be .exe/.com/.cmd/.bat only
- Task 7: minor (deferred): realpathSync(cwd) raw ENOENT instead of OrchestraError
- Task 7: minor (deferred): missing tests — timeout stands on end_turn during grace; close() kills terminals; terminal grandchild killed
- Task 7: fix round 1/5 (2 addressed, 0 open — terminal env resolution/exposure; orphan group reaping; commits 54b5b8e..79b68cf)
- Task 7: minor (deferred): repeated group kill on long-dead pid could hit a reused group-leader pid — add one-shot reaped flag
- Task 7: carry → Task 8/19: on Windows env keys are case-insensitive — broker must compare sensitive keys case-insensitively; merged spawn env may hold duplicate PATH/Path
- Task 7: complete (commits 7593f61..79b68cf, review clean after 1 fix round; POSIX orphan tests first run on CI)
- Task 8: implementer done e3df153 (fs inside worktree auto-allowed per spec §13 (brief said ask) — spec wins; StartSessionOptions.timeouts added to P0.7 code; max_tokens/refusal/error → failed)
- Task 8: carry → Task 19: deny-list string matching misses `sh -c "git push"`, `git -c k=v push`, `rm -fr`; HOME/USERPROFILE not in sensitive env list
- Task 8: minor (deferred): finish() DB error leaves run row `running`, no run.ended
- Task 8: minor (deferred): `done: Promise.resolve(undefined as never)` placeholder cast
- Task 8: minor (deferred): coalesced run.output ts = flush time, not first chunk
- Task 8: minor (deferred): onProcess runs.update unguarded — DB error fails session start
- Task 8: fix round 1/5 (1 addressed partially, 1 open — empty/relative location paths resolved to worktree; commits e3df153..9ff4edf)
- Task 8: fix round 2/5 (1 addressed — empty/relative locations unplaceable; commits 9ff4edf..753afe1)
- Ruling: relative locations that escape the worktree (`../x`) are DENIED (outside_worktree) rather than asked — fail-closed is stricter than the ruled "ask"; acceptable — cost if wrong: user not offered a choice for a malformed agent request
- Task 8: minor (deferred): win32 root-relative paths (`/foo`, `\foo`) count as absolute and resolve onto the worktree drive (not an escape; defense-in-depth)
- Task 8: minor (deferred): docs/decisions.md line "Core không ghép đường dẫn tương đối với worktree" inaccurate — allInside still resolves
- Task 8: complete (commits 79b68cf..753afe1, review clean after 2 fix rounds)
- Task 9: implementer done 868bb22 (real adapters initialize OK: claude 0.95.0, codex 0.16.0; run-once commits only on succeeded)
- Task 9: carry → Task 24: @zed-industries/codex-acp deprecated upstream → evaluate @agentclientprotocol/codex-acp
- Task 9: carry → Task 10: SEA must use --agent-command (no dynamic import of mock-agent)
- G0 check (controller, real claude-agent-acp 0.95.0, ORCHESTRA_HOME short temp): run succeeded end_turn, commit cf17428 on orchestra/<id>-R1 adding multiply(), events run.started/16×run.output/permission.resolved/run.ended, runs row cost $0.386 pid stored, permission Edit allowed by policy (in_worktree), main repo untouched, transcript 48 lines no raw secrets.
- G0 FINDING (Important, must fix before G0 passes): on Windows `git worktree add` fails "'$GIT_DIR' too big" when the worktree path is long (scratchpad home: ~234 chars). Cause: 64-hex repo hash + 26-char ULID + key. Ruling: shorten repo hash dir to first 16 hex chars of SHA-256 (collision risk negligible per user) and keep worktree layout `<dataDir>/worktrees/<taskId>/<key>`; add a guard that fails early with a clear message if the worktree path would exceed ~200 chars on Windows — cost if wrong: existing data dirs under 64-hex names orphaned (none in production yet)
- Task 9: review Approved (spec ✅); G0 finding (path length) treated as confirmed real gap → fix loop
- Task 9: minor (deferred): run-once permission test exit-code assertion tautological; doesn't assert guarded.txt absent
- Task 9: minor (deferred): registry agent-specific hint only when installed && !ready
- Task 9: minor (deferred): TTY asker EOF (Ctrl-D) hangs until abort; concurrent asks share stdin
- Task 9: minor (deferred): 'a' picks first allow option (often allow_always) — prefer allow_once
- Task 9: minor (deferred): render-event run.output payload cast without null guard
- G0 re-check after ab8514e (controller, real claude, long scratchpad ORCHESTRA_HOME → repos/fd64f12137b66092): succeeded end_turn, commit 754ef54, cost $0.143, main repo clean. G0 functionally PASSED (Task 10 SEA spike still pending for P0 completion).
- Task 9: minor (deferred): failed `git worktree add -b` leaves the new branch behind (seen in G0 repo) — cleanup on failure
- Task 9: fix round 1/5 (2 addressed, 0 open — 16-hex repo hash + win32 215-char worktree pre-check; run-once failure summary; commits 868bb22..ab8514e)
- Task 9: complete (commits 753afe1..ab8514e, review clean after 1 fix round)
- Task 10: implementer done 0b9caa6 (node --build-sea native, ESM main, 92.1 MiB exe, node:sqlite OK, migrations via esbuild define; adapters PATH-only in SEA)
- Task 10: minor (deferred): build-sea doesn't assert non-empty embedded migrations
- Task 10: minor (deferred): build:sea needs Node with --build-sea (>=25.x) — fail early with clear message; record min build Node
- Task 10: minor (deferred): run-once `--agent mock` bare catch hides real import errors
- Task 10: minor (deferred): failed --build-sea leaves node-unsigned in dist/sea (darwin/signtool paths untested)
- Task 10: complete (commits ab8514e..0b9caa6, review clean; controller ran dist/sea/orchestra-core.exe version OK)
- P0 COMPLETE (Tasks 1–10). G0 evidence recorded above. STOP per handover: report to user and wait for confirmation before P1 (Task 11).
