# Orchestra — Kiến trúc triển khai & kế hoạch thực hiện

## HANDOVER — đọc phần này trước

Bạn là agent tiếp nhận việc triển khai Orchestra. Người giao việc không ở cạnh để trả lời liên tục, nên phần này gom mọi thứ bạn cần để tự chạy.

**Nguồn sự thật**
- Đặc tả: Claude Docs "Orchestra – Đặc tả kiến trúc hệ thống điều phối đa AI agent trong IDE", link `https://claude.ai/artifact/CrAj2vZgrrA6mj9qcmzzzG`, doc id `5ff1f68a-c8b9-4bce-bd9f-b6ffcbc9ae85`, tab `85cbaa06-f542`, node nội dung `9ea31643-c1c2`. Đọc bằng Claude Docs connector (`read`, ref `{"object":"node","id":"9ea31643-c1c2"}`, container `{"kind":"project","id":"5ff1f68a-c8b9-4bce-bd9f-b6ffcbc9ae85"}`). Kết quả khoảng 190K ký tự XML, nên lưu ra file rồi đọc từng đoạn. Sơ đồ máy trạng thái là node `b85d2303-a192`, sơ đồ lộ trình là node `cc3fdd48-855b`.
- **Việc đầu tiên:** chép nội dung đặc tả (phần chữ, giữ nguyên các khối code/schema/SQL) vào `docs/spec.md` trong repo, để từ đó về sau mọi phiên làm việc đều tra được offline. Chép file kế hoạch này vào `docs/plan.md`.
- Khi đặc tả và kế hoạch mâu thuẫn, **đặc tả thắng**. Ghi lại mâu thuẫn vào `docs/decisions.md`.

**Phạm vi được giao:** P0 và P1 (mục 2 và 3 bên dưới), dừng ở **cổng G1**. P2–P4 (mục 4) chỉ là định hướng, chưa làm.

**Quy tắc làm việc**
- Repo: `C:\Users\kuon\code\orchestra-ext` (Windows 11, hiện trống, chưa có git). Chạy `git init`, làm trên nhánh `main`. Mỗi task (P0.x, P1.x) là một hoặc vài commit, message bắt đầu bằng mã task, ví dụ `P0.3: store + migrations`. Không push và không tạo remote nếu chưa được yêu cầu.
- Làm theo TDD: viết test trước cho máy trạng thái, validator, permission, scheduler và git. Một task chỉ coi là xong khi `pnpm -r typecheck && pnpm -r test && pnpm lint` xanh.
- Máy phát triển là Windows: viết code xử lý đường dẫn, kill tiến trình và quyền file cho cả 3 hệ điều hành ngay từ đầu, đừng để Windows làm sau.
- Mặc định dùng `mock-agent`. Chỉ gọi agent thật (Claude Code, Codex) ở P0.9, P1.14 và G1, với task nhỏ trên `e2e/fixtures/sample-repo`, để tiết kiệm hạn mức của người dùng. Không đọc và không lưu credential của agent.
- Tra tài liệu thư viện (ACP SDK, MCP SDK, node:sqlite, ajv) bằng context7 trước khi code. Lưu ý đã biết: ACP TS SDK đã deprecate `ClientSideConnection`, chuyển sang API fluent `client()`.
- Ghi mọi quyết định nhỏ ngoài đặc tả (tên gói, phiên bản đã ghim, ánh xạ chế độ…) vào `docs/decisions.md`, mỗi mục một dòng kèm lý do.

**Khi nào dừng lại và hỏi người dùng**
- Spike P0.9/P0.10 cho thấy một lựa chọn nền tảng của đặc tả không khả thi (ACP SDK, `node:sqlite` trong SEA, `git merge-tree --write-tree`).
- Cần chi tiêu đáng kể cho agent thật, hoặc cần cài phần mềm hệ thống (Node 24, git mới, pnpm).
- Đạt G0 và đạt G1: báo cáo bằng chứng (lệnh đã chạy, output chính, commit hash) rồi chờ xác nhận trước khi đi tiếp.

**Báo cáo tiến độ:** cập nhật bảng trạng thái ở cuối `docs/plan.md` (mã task, trạng thái, commit, ghi chú) sau mỗi task.

---

## Context

Tài liệu "Orchestra – Đặc tả kiến trúc hệ thống điều phối đa AI agent trong IDE" (Claude Docs, rev 45) đã chốt thiết kế: một **core** Node/TS chứa toàn bộ logic, các **client IDE mỏng** (VS Code/Antigravity, IntelliJ) dùng chung một Web UI React, **agent** (Claude Code, Codex qua ACP; agy qua headless) chạy làm tiến trình con trong git worktree riêng, cùng kênh chat qua `orchestra-mcp`. Lộ trình 5 giai đoạn P0–P4 có cổng nghiệm thu G0–G4, trong đó **G1** (task trọn vòng bằng dòng lệnh, Claude + Codex, chưa cần IDE) là quan trọng nhất.

Kế hoạch này biến đặc tả thành kiến trúc code cụ thể và thứ tự công việc. Các quyết định đã chốt với người dùng:
- **Nhân lực:** 1 người + Claude Code → làm tuần tự, task nhỏ, task nào cũng có test chứng minh.
- **Độ chi tiết:** P0–P1 chia tới từng task, P2–P4 ở mức hạng mục + cổng nghiệm thu (sẽ chi tiết hóa khi tới nơi).
- **Remote SSH/Dev Container:** ngoài phạm vi 1.0.

Thư mục làm việc `C:\Users\kuon\code\orchestra-ext` hiện trống, chưa có git: monorepo dựng mới tại đây.

---

## 1. Kiến trúc triển khai

### 1.1 Monorepo (theo §3 của đặc tả, bổ sung phần tooling)

```
orchestra-ext/
├─ pnpm-workspace.yaml, tsconfig.base.json, vitest.workspace.ts, .github/workflows/ci.yml
├─ packages/
│  ├─ protocol/     # kiểu TS + JSON Schema (plan.v1, report.v1, review.v1, config.v1, RPC, AgentEvent, mã lỗi) + validator ajv
│  ├─ core/         # orchestra-core: binary có 3 lệnh con: serve | run | mcp
│  │  └─ src/
│  │     ├─ store/          # node:sqlite, migrations/*.sql, EventStore, Transcript (JSONL + lọc bí mật)
│  │     ├─ config/         # gộp 3 lớp, kiểm config.v1, quy tắc "repo chỉ siết chặt", trust.json
│  │     ├─ workspace/      # GitCli (thử lại khi gặp index.lock), WorkspaceManager, chạy verify
│  │     ├─ agents/         # AgentAdapter, acp/, headless/ (P3), AgentRegistry, health
│  │     ├─ policy/         # PermissionBroker, BudgetTracker, timeouts, so khớp glob
│  │     ├─ orchestrator/   # TaskService (máy trạng thái), Planner, Scheduler, RunManager,
│  │     │                  # ContextBuilder, ReviewEngine, Integrator, prompts/
│  │     ├─ rpc/            # RpcServer ws + core.lock + hello/token + gom batch 50 ms
│  │     ├─ mcp/            # orchestra-mcp (stdio MCP → client RPC)
│  │     └─ cli/            # `orchestra run` (client dòng lệnh, phục vụ G1)
│  ├─ mock-agent/   # agent ACP chạy theo kịch bản (YAML/JSON) để kiểm thử
│  ├─ web-ui/       # (P2) React + Vite + Zustand
│  └─ vscode/       # (P2) extension VS Code + Antigravity
├─ intellij/        # (P3) plugin Kotlin/Gradle
└─ e2e/             # kịch bản đầu-cuối + repo mẫu
```

Tooling mặc định: **pnpm workspaces**, Node **24 LTS** (`node:sqlite`, SEA), TypeScript strict, **Vitest**, **ajv** (JSON Schema 2020-12), `ulid`, `ws`, `picomatch` (glob lệnh/đường dẫn), `@modelcontextprotocol/sdk` (orchestra-mcp), `@agentclientprotocol/sdk` ở phiên bản cố định.

### 1.2 Phân tầng trong core (chỉ được phụ thuộc xuống dưới)

```
rpc / cli / mcp            ← lối vào: chỉ gọi service, không chứa nghiệp vụ
orchestrator               ← TaskService là nơi DUY NHẤT ghi cột state
policy                     ← PermissionBroker, BudgetTracker (nhận sự kiện, trả quyết định)
agents | workspace         ← adapter cho agent / git (không biết gì về task)
store | config | protocol  ← nền
```

Các bất biến của đặc tả phải hiện ra trong code như sau:
- **Chỉ một nơi ghi trạng thái:** `TaskService.transition(entity, to, reason)` tra bảng chuyển trạng thái thuần (`taskTransitions`, `subtaskTransitions`); chuyển không hợp lệ thì ném `InvalidState` (-32003).
- **Ghi trước, phát sau:** mỗi lần chuyển trạng thái chạy `db.transaction(() => { update state; events.append(...) })`, commit xong mới gọi `bus.emit(event)`. RpcServer chỉ phát lại những gì đã lấy từ `events` (đã có `seq`).
- **Khóa theo task:** `Map<taskId, Mutex>` bọc mọi lần chuyển trạng thái của một task; run vẫn chạy song song vì mỗi run là một tiến trình con.
- **Agent là hộp đen:** orchestrator chỉ thấy `AgentAdapter` / `AgentSession` / `AgentEvent` (§5). Mọi chi tiết ACP nằm trong `agents/acp/`.
- **Agent không đáng tin:** `fs/*` đi qua `realpath` + kiểm tra nằm trong worktree; sau mỗi run kiểm tra `git status` của repo chính không đổi.

### 1.3 Luồng dữ liệu một run

`Scheduler` chọn subtask `ready` → `WorkspaceManager.createWorktree` → `ContextBuilder` ghi `ORCHESTRA_TASK.md` → `RunManager.start(kind, agent, mode)` → `adapter.startSession` → `session.prompt()` trả về `AsyncIterable<AgentEvent>` → (a) ghi transcript JSONL, (b) `permission_request` chuyển sang `PermissionBroker`, (c) `usage` chuyển sang `BudgetTracker`, (d) sự kiện đã gộp → `events` → client → `done` → đọc `ORCHESTRA_RESULT.json`, kiểm schema → `WorkspaceManager.commitAll` → `TaskService.transition(subtask, in_review)` → `ReviewEngine` …

### 1.4 Điểm đặc tả cần chốt khi code (không chặn việc bắt đầu)

1. **ACP TS SDK:** `ClientSideConnection` đã bị deprecate, SDK mới dùng API fluent `client()`. Spike P0 xác nhận tên gói, cách khởi tạo và phiên bản sẽ ghim.
2. **Hai bộ tên chế độ:** `SessionOptions.mode` (`read_only | edit | full`) khác chế độ quyền (`read_only | ask | allow_listed`). Đề xuất: `mode` của session nói lên vai trò, còn chế độ quyền là chính sách của `PermissionBroker`; ánh xạ là planner/reviewer → `read_only`, implementer → `edit` + `permissions.defaultMode`.
3. **`node:sqlite` trong Node SEA** trên Windows/macOS: thử ngay ở P0, vì SEA là nền của gói IntelliJ.
4. Trạng thái `blocked` và `skipped` của subtask, cùng `paused`, `cancelled`, `failed` của task, là trạng thái ngoài sơ đồ chính: khai báo rõ trong bảng chuyển trạng thái.

---

## 2. P0 — Nền móng (chi tiết) · ước lượng ~2–3 tuần

| # | Việc | File chính | Hoàn thành khi |
|---|---|---|---|
| P0.1 | `git init`; dựng pnpm workspace, tsconfig strict, Vitest, ESLint/Prettier; CI GitHub Actions ma trận macOS/Linux/Windows chạy lint + test | gốc repo, `.github/workflows/ci.yml` | CI xanh trên 3 hệ điều hành với một test giả |
| P0.2 | Gói `protocol`: kiểu `AgentEvent`, `AgentAdapter`, các method/event RPC (§9), mã lỗi -32001…-32007; schema `plan.v1`, `report.v1`, `review.v1`, `config.v1`; validator ajv biên dịch sẵn | `packages/protocol/src/{types,schemas,errors,validate}.ts` | Test fixture hợp lệ/không hợp lệ cho từng schema |
| P0.3 | `store`: wrapper `node:sqlite` (WAL, `transaction()`), migration `001_init.sql` đúng lược đồ §6 (kể cả `runs.pid`), `PRAGMA user_version`; `EventStore.append/since(seq)`; thư mục dữ liệu `~/.orchestra/repos/<sha256>/` quyền 0700; ID ULID | `core/src/store/*` | Test migration từ DB rỗng, phát lại theo `sinceSeq`, rollback giao dịch |
| P0.4 | `Transcript`: ghi JSONL cho mỗi run, lọc các mẫu khóa API trước khi ghi | `core/src/store/transcript.ts` | Test lọc bí mật |
| P0.5 | `GitCli` + `WorkspaceManager`: tạo/xóa worktree ngoài repo, nhánh `orchestra/<task>/<key>`, `commitAll(msg)`, `diff(base..head)`, thêm vào `.git/info/exclude`, thử lại 5 lần × 1 s khi gặp `index.lock`; kiểm phiên bản git có `merge-tree --write-tree` | `core/src/workspace/*` | Test trên repo tạm: tạo/commit/diff/dọn worktree, cả trên Windows (đường dẫn dài, CRLF) |
| P0.6 | `mock-agent`: agent ACP viết bằng phía agent của SDK, chạy theo kịch bản (`ORCHESTRA_MOCK_SCENARIO=path`): trả lời, sửa file, xin quyền, gửi `usage`, treo, thoát đột ngột, ghi `ORCHESTRA_RESULT.json` đúng hoặc sai schema | `packages/mock-agent/*`, `scenarios/*.json` | Chạy độc lập được, có kịch bản mẫu cho mọi tình huống ở §14 |
| P0.7 | `AcpAdapter`: spawn tiến trình con, `initialize` / `authenticate` / `session/new` (cwd tuyệt đối) / `session/prompt` / `session/cancel`; ánh xạ `session/update` sang `AgentEvent`; tự phục vụ `fs/*` (realpath, chặn symlink ra ngoài); `terminal/*` chạy trong worktree; `request_permission` gọi callback; timeout idle/hard; dừng cả cây tiến trình (Windows: `taskkill /T /F`) | `core/src/agents/acp/*` | Test hợp đồng với `mock-agent` cho cả 6 kịch bản |
| P0.8 | `PermissionBroker` bản tối thiểu (chặn ngoài worktree, `denyCommands` mặc định, còn lại hỏi qua callback) + `RunManager` (mở session, thu sự kiện, ghi transcript và events, đóng session, lưu `pid`) | `core/src/policy/permission.ts`, `orchestrator/run-manager.ts` | Run với mock-agent để lại đủ dòng trong `runs`, `events` và transcript |
| P0.9 | Spike agent thật: ghim `@agentclientprotocol/claude-agent-acp`, `AgentRegistry.healthCheck` (CLI có trong PATH, phiên bản, `initialize`); lệnh `orchestra-core run-once --agent claude --prompt "…"` trên repo mẫu; thu transcript làm fixture | `core/src/agents/registry.ts`, `core/src/cli/run-once.ts` | — |
| P0.10 | Spike đóng gói: esbuild + Node SEA cho core trên 1 hệ điều hành, xác nhận `node:sqlite` và spawn ACP chạy trong binary | `scripts/build-sea.mjs` | Binary chạy được `run-once` |

**Cổng G0:** Claude Code chạy 1 run trong worktree qua `run-once`, có commit trong nhánh worktree, sự kiện nằm trong SQLite và transcript; test P0 xanh trên CI 3 hệ điều hành.

---

## 3. P1 — Lõi dòng lệnh (chi tiết) · ước lượng ~4–6 tuần

Thứ tự dưới đây là thứ tự làm. Mỗi việc kèm unit test; P1.13 là bài kiểm tra tổng.

| # | Việc | File chính | Hoàn thành khi |
|---|---|---|---|
| P1.1 | **Config:** gộp mặc định → `~/.orchestra/config.json` → `.orchestra/orchestra.config.json`; kiểm `config.v1`; repo chỉ được siết chặt quyền; lệnh agent khai trong repo phải có trong `trust.json` (hash); theo dõi file thay đổi, lỗi thì giữ cấu hình hợp lệ gần nhất | `core/src/config/*` | Test gộp, siết chặt, tin cậy |
| P1.2 | **TaskService + máy trạng thái:** bảng chuyển trạng thái thuần cho task (draft…completed + paused/cancelled/failed) và subtask (pending…merged + changes_requested/blocked/skipped); `transition()` có khóa theo task, ghi trong giao dịch rồi mới phát; `task.create` có `clientRequestId` chống tạo trùng | `orchestrator/task-service.ts`, `state-machine.ts` | Test bảng: mọi cặp trạng thái hợp lệ/không hợp lệ |
| P1.3 | **ContextBuilder + prompts + đọc kết quả:** tạo `ORCHESTRA_TASK.md`; mẫu prompt cho 5 loại run (plan/implement/review/fix/integrate_fix); đọc `ORCHESTRA_RESULT.json`, không có thì lấy khối JSON cuối; sai schema thì gửi lỗi cho agent sửa 1 lần | `orchestrator/context-builder.ts`, `prompts/*.md`, `result-extractor.ts` | Snapshot prompt; test đọc kết quả |
| P1.4 | **Planner:** run `plan` chế độ `read_only` trên worktree tại `base_commit`; kiểm `plan.v1` + key không trùng, `dependsOn` tồn tại, không có chu trình, đánh cờ khi `paths` chồng nhau; thử lại tối đa 2 lần; chế độ `auto` tự duyệt; `plan.update` có `baseVersion` (VersionConflict) | `orchestrator/planner.ts`, `plan-validate.ts` | Test DAG/chu trình/chồng lấn; e2e với mock planner |
| P1.5 | **AgentRegistry + Scheduler:** tạo adapter từ cấu hình; chọn agent theo vai trò, tôn trọng `preferredAgent`, chọn agent ít run nhất, `maxConcurrent` mỗi agent, `maxParallelRuns` mỗi task; subtask `pending → ready` khi mọi phụ thuộc đã `merged`; agent chưa sẵn sàng thì giao agent khác, không còn ai thì `blocked` | `agents/registry.ts`, `orchestrator/scheduler.ts` | Test lập lịch trên DAG với giới hạn đồng thời |
| P1.6 | **Luồng implement:** worktree từ đỉnh nhánh tích hợp, run `implement` chế độ `edit`, tự commit `[orchestra] <key>: <title> (<agent>)`, đọc `report.v1` | `orchestrator/execute.ts` | e2e mock: subtask tới `in_review` |
| P1.7 | **ReviewEngine:** reviewer khác implementer (ưu tiên khác nhà cung cấp), run `review` chế độ `read_only`, đầu vào là diff + tiêu chí + báo cáo; kiểm `review.v1`; ép thành `request_changes` nếu còn blocker/major hoặc `met:false`; vòng `fix` tối đa `maxReviewRounds`, hết vòng hoặc `reject` thì `blocked` | `orchestrator/review-engine.ts` | Test quy tắc ép verdict; e2e có 1 vòng sửa |
| P1.8 | **Integrator:** worktree tích hợp riêng; kiểm `git merge-tree --write-tree` → `merge --no-ff`; xung đột thì run `fix` (rebase); chạy `verify`; lỗi thì `integrate_fix` tối đa `maxIntegrationFixes`; xong thì `awaiting_user_review` | `orchestrator/integrator.ts` | Test git: gộp sạch, xung đột, verify lỗi |
| P1.9 | **PermissionBroker đầy đủ + BudgetTracker:** thứ tự `deny` → ngoài worktree → chế độ → `allow` → hỏi; hết 120 s thì từ chối; lưu `permission_requests`. Cộng dồn usage theo run/task/agent, phát `budget.warning` ở 80%, ở 100% thì task chuyển `paused` | `policy/*` | Test bảng quyết định; test ngưỡng ngân sách |
| P1.10 | **RpcServer + core.lock:** chỉ nghe `127.0.0.1` cổng ngẫu nhiên, token 32 byte, `core.lock` quyền 0600 (Windows: ACL người dùng), từ chối kết nối có header `Origin`; `hello` + `protocolVersion`; mọi method ở §9; `events.subscribe(sinceSeq)` gửi bù; gom `run.output` theo 50 ms; mỗi repo đúng một core; tự tắt sau 10 phút rảnh | `core/src/rpc/*` | Test tích hợp bằng client ws: xác thực, gửi bù, mã lỗi |
| P1.11 | **Khôi phục:** khi khởi động, run đang `running` chuyển `failed(core_restart)`, dừng PID mồ côi, subtask về `ready`; `task.pause/resume/cancel`; `review.decide` (keep_branch mặc định / merge / request_changes / reject); dọn worktree, giữ nhánh theo `keepBranches` | `orchestrator/recovery.ts`, `task-service.ts` | e2e: kill core giữa run rồi khôi phục |
| P1.12 | **CLI `orchestra run "<mô tả>"`:** là một client RPC: tạo task, in kế hoạch, hỏi duyệt, stream hoạt động, hỏi quyền ngay trong terminal, cuối cùng hỏi quyết định. Thêm `orchestra status`, `orchestra decide` | `core/src/cli/*` | Chạy trọn vòng với mock |
| P1.13 | **E2E core:** 3 mock-agent; kịch bản đường thuận, có vòng sửa review, có lỗi verify tích hợp, xung đột gộp, agent treo, agent crash | `e2e/core/*.test.ts` | Xanh trên CI 3 hệ điều hành |
| P1.14 | **Codex qua ACP:** ghim `@zed-industries/codex-acp`, kiểm tra sức khỏe, thu fixture transcript | `agents/registry.ts`, fixtures | — |
| P1.15 | **orchestra-mcp (FR-15):** `orchestra-core mcp` qua stdio, 11 tool ở §11 ánh xạ sang RPC, `readOnlyHint`, `orchestra_decide` không có `merge`; tự khởi chạy core khi cần | `core/src/mcp/*` | Test tool → RPC; dùng thử từ Claude Code CLI |

**Cổng G1 (bắt buộc đạt trước khi làm UI):** trên một repo mẫu cố định (`e2e/fixtures/sample-repo`), `orchestra run "…"` đi trọn vòng: Claude lập kế hoạch → Claude và Codex làm song song ≥2 subtask → review chéo (có ≥1 vòng sửa) → gộp → verify xanh → `keep_branch`. Lặp lại cùng task đó từ Claude Code CLI qua `orchestra-mcp`. Repo chính không bị đổi ngoài nhánh `orchestra/*`.

---

## 4. P2–P4 — Mốc và cổng nghiệm thu

### P2 · VS Code + Antigravity · ~4–5 tuần
- **web-ui:** lớp `HostBridge` trừu tượng (postMessage hoặc JBCefJSQuery), RPC client + store Zustand đồng bộ theo `seq`; 7 màn hình ở §10 (Bảng task, Tạo task, Duyệt kế hoạch có cảnh báo chồng lấn, Dòng hoạt động, Duyệt quyền, Duyệt kết quả với `keep_branch` là nút chính, Agent); i18n vi/en; theme theo IDE.
- **vscode:** khởi chạy hoặc kết nối core qua `core.lock`; chuyển tiếp khung RPC; tự xử lý `ide.*`; `orchestra-git:` `TextDocumentContentProvider` + `vscode.diff`; các lệnh, status bar, CSP chặt; chỉ dùng API ổn định; xử lý `ui.reveal_requested`.
- **Đóng gói:** SEA cho 5 nền tảng; VSIX theo từng nền tảng; publish lên Open VSX để thử trên Antigravity.
- **Kênh chat P2:** `orchestra.connectChatHosts` (gộp cấu hình, hiện diff trước khi lưu, đoạn `orchestra:begin/end`, có Ngắt kết nối), cài shim; chat participant `@orchestra` (chỉ đăng ký khi API có); `registerMcpServerDefinitionProvider` cho Copilot.
- Test bằng `@vscode/test-electron`.
- **G2:** task trọn vòng từ VS Code và từ Antigravity IDE, duyệt quyền và diff trong IDE.

### P3 · IntelliJ + agy · xong 2026-11-19 (G3 đã xác nhận)
Kế hoạch chi tiết: `docs/superpowers/plans/2026-11-18-p3-g3.md`, thiết kế: `docs/superpowers/specs/2026-11-18-p3-g3-design.md`, bàn giao: `docs/handover-p3.md`.
- **agy qua ACP** (thay cho HeadlessAdapter): agent `agy` dựng sẵn chạy `agy acp`, mode `plan` cho run chỉ đọc và `default` cho run sửa code, không bao giờ `auto` (P4.7 đổi: run chỉ đọc cũng dùng `default`).
- **intellij/:** tool window `JBCefBrowser` nạp web-ui từ host giả `http://orchestra.localhost/`; cầu nối `JBCefJSQuery`; dùng chung core với VS Code qua `core.lock`; `DiffManager`, thông báo, status bar, action (New Task, from Selection, Check Agents, kết nối trợ lý chat); tải core ở lần chạy đầu và kiểm theo bảng SHA-256 nhúng trong plugin; CI chạy test Kotlin, build và Plugin Verifier; release đính kèm zip vào GitHub Release.
- **Core:** ghi lại client nào duyệt kế hoạch; ghi file trợ lý chat và shim chuyển vào core (`chatHosts.*`), VS Code và IntelliJ dùng chung; review chỉ đọc không có kết quả thì nhắc reviewer một lần trong cùng session.
- **Copilot trên JetBrains:** `.mcp.json` ở gốc repo qua "Connect Chat Assistants".
- **G3 (định nghĩa mới):** task tạo trong IntelliJ, kế hoạch duyệt trong VS Code, board VS Code cập nhật trực tiếp, mọi quyền trả lời trong IntelliJ, agy implement một subtask và review subtask kia (đối tác: 9router), verify xanh, `keep_branch` và diff trong IntelliJ. Driver: `scripts/g3/run-g3.mjs`.

### P4 · Bản 1.0 cho chính người dùng · code xong 2026-11-21, chờ G4 thật
Bản 1.0 dành cho chính người dùng, không nhắm phát hành rộng (người dùng nói ngày 2026-11-20). Thiết kế: `docs/superpowers/specs/2026-11-20-p4-design.md`, kế hoạch: `docs/superpowers/plans/2026-11-20-p4-g4.md`, bàn giao: `docs/handover-p4.md`.

**Làm trong P4**
- **Xem tiến độ task:** thẻ board có thanh bước (Plan, Duyệt, Implement, Tích hợp, Kết quả) và việc cuối cùng của từng subtask; bấm thẻ mở màn chi tiết task (log hoạt động từng subtask, kế hoạch đã duyệt, review, tích hợp, mọi nút điều khiển). Màn Hoạt động bị bỏ. Core thêm `progress` vào `task.list`/`task.get` và RPC `task.events`.
- **Chạy tiếp task `failed` (FR-10):** core ghi `failedFrom`, RPC `task.continue` sửa theo lý do hỏng rồi đưa task về đúng trạng thái đó; cùng task, cùng nhánh, không duyệt lại kế hoạch. Sau `main_repo_modified` người dùng phải xác nhận sau khi thấy danh sách file đã đổi. MCP `orchestra_control` có thêm `continue`.
- **Chọn agent và model:** ô chọn planner và phần Nâng cao (ghim model theo loại run) khi tạo task, `plan.forecast` khi duyệt kế hoạch, model/tier/cooldown ở màn Agent, `run.model_changed` trong log.
- **Sửa agy:** thông báo dịch vụ (ví dụ tài khoản bị khoá) coi như agent không dùng được; run chỉ đọc dùng mode `default` thay cho `plan`; health của agy chỉ thăm dò khi agy được cần.
- **Vận hành:** task kẹt `running` được `recover()` chạy tiếp khi core mở repo (có e2e), `purgeOldTasks` theo `retentionDays`, log JSON xoay vòng (`util/log.ts`) đều đã có sẵn, P4 chỉ kiểm lại (xem `docs/decisions.md`, P4.15).

**Để sau 1.0** (người dùng đồng ý 2026-11-20; `HeadlessAdapter` và FR-13 cho reviewer chỉ đọc đã làm ở P5, còn lại để sau: agent headless làm planner hoặc implementer, `node-pty`): FR-14; bảng thống kê theo agent; xuất báo cáo Markdown (FR-12 phần xuất); kết nối trợ lý chat ở phạm vi người dùng và tự phát hiện trợ lý đã cài; lệnh "Xuất gói chẩn đoán"; kiểm tay trên DataGrip 2026.2; probe agy chỉ `initialize` (cần agy thật để kiểm).

**Bỏ hẳn** (chỉ có ích khi phát hành cho người khác): JetBrains Marketplace và ký plugin (plugin vẫn cài từ zip trên GitHub Release); ký số và notarize macOS; kiểm tra khói hằng đêm với agent thật; rà soát điều khoản sử dụng của từng CLI.

**G4 (định nghĩa mới, thay "kiểm tra khói ổn định trong một tuần"):**
1. CI xanh trên 3 hệ điều hành ở commit cuối của nhánh P4.
2. Một lần chạy thật trong VS Code trên `e2e/fixtures/sample-repo`, Claude + 9router: task hai subtask; theo dõi thanh bước và dòng việc cuối trên board; màn chi tiết có log và review; sửa một file tracked ở repo chính để task hỏng với `main_repo_modified`; hoàn tác, bấm Chạy tiếp và xác nhận; task tới `awaiting_user_review`, verify xanh, `keep_branch`; mở lại VS Code, board và màn chi tiết vẫn đủ.
3. Bằng chứng chấm bằng `scripts/g4/evidence.mjs` (7 mục), kèm ảnh chụp. Driver hồi quy với mock agent: `node scripts/g4/run-g4.mjs --mock`.
4. Người dùng xác nhận; không tự tuyên bố G4 đạt.

### P5 · Agent headless làm reviewer và bốn sửa nhỏ sau P4 · code xong 2026-11-21, chờ cổng P5
Nhánh `feat/p5` tách từ `feat/p4-g4` (`81c537d`; G4 thật chưa chạy, người dùng cho gác lại để làm P5). Thiết kế: `docs/superpowers/specs/2026-11-21-p5-design.md`, kế hoạch: `docs/superpowers/plans/2026-11-21-p5.md`, bàn giao: `docs/handover-p5.md`.

**Làm trong P5**
- **FR-13 + `HeadlessAdapter`:** CLI không có ACP khai bằng `transport: "headless"` chạy làm **reviewer chỉ đọc** (người dùng chốt: không làm planner hay implementer). Cấu hình thêm `answerPath`, `healthArgs`; prompt đi qua `{prompt}`, `{promptFile}` hoặc stdin; ba kiểu output (`text`, `json`, `stream-json`); hai mốc thời gian; health không bao giờ gửi prompt; thay đổi reviewer để lại trong worktree bị hoàn tác (`keepReadOnly`, như mọi reviewer). `subtask.retry`/`subtask.reassign` từ chối agent không có vai trò implementer. Xem spec mục 5 (HeadlessAdapter), mục 12 và `docs/usage-vscode.md` §2.8.
- **Truy vấn N+1:** `task.list` suy `failedFrom`/`failedReason` của các task `failed` cũ bằng một truy vấn events (chia lô 500 id) thay vì một truy vấn mỗi task.
- **Scheduler:** `AgentRegistry.needsProbe()`; một tick không còn chạy các vòng kiểm health vô ích khi agy không được cần.
- **Timeline:** màn chi tiết task chỉ render lại run có thay đổi (`reuseTimeline` giữ identity của block, `React.memo`, handler ổn định).
- **Bỏ ghim model:** `task.continue` nhận `clearModels?: RunKind[]`; hộp thoại Chạy tiếp có bước **Pinned models**; MCP `orchestra_control` `continue` nhận `clearModels`.

**Không làm** (để sau): agent headless làm planner hoặc implementer, `node-pty`, ghim model cho agent headless, agent headless có sẵn trong cấu hình mặc định, cờ `hello.capabilities`.

**Cổng P5:** (1) `pnpm run typecheck && pnpm run lint && pnpm test` xanh và `./gradlew test` xanh; (2) hội thoại agy giữ 28 trước và sau; (3) driver mock G4 vẫn PASS 7/7; (4) CI của PR P5 xanh trên 3 hệ điều hành; (5) người dùng xác nhận, không tự tuyên bố đạt. Lần chạy với CLI headless thật là tuỳ chọn và phải hỏi người dùng trước (chọn CLI cùng người dùng).

**Tổng ước lượng cho 1 người + Claude Code:** khoảng 16–22 tuần. Sai số lớn nhất nằm ở P1 (độ ổn định của agent thật) và P3 (agy và IntelliJ).

---

## 5. Rủi ro cần xử lý sớm (đưa lên đầu hàng đợi)

| Rủi ro | Xử lý ở |
|---|---|
| API ACP SDK đổi (fluent `client()`, v2 đang là bản nháp) | Spike P0.7/P0.9, ghim phiên bản, test hợp đồng |
| `node:sqlite` hoặc spawn trong SEA, nhất là trên Windows | Spike P0.10 |
| Hành vi worktree/đường dẫn trên Windows (path dài, CRLF, `taskkill`) | Test P0.5/P0.7 chạy trên CI Windows ngay từ đầu |
| Agent thật không ghi `ORCHESTRA_RESULT.json` ổn định | P1.3 fallback lấy khối JSON cuối + sửa 1 lần; tinh chỉnh prompt bằng transcript thật |
| Chi phí khi chạy thử agent thật | Ngân sách mỗi task trong cấu hình thử nghiệm; mặc định dùng mock-agent |

---

## 6. Kiểm chứng

- **Mỗi task:** `pnpm -r test` (Vitest) xanh, `pnpm -r typecheck` và `pnpm lint` sạch; CI ma trận 3 hệ điều hành.
- **G0:** `orchestra-core run-once --agent claude --repo e2e/fixtures/sample-repo --prompt "…"`, sau đó kiểm tra `sqlite3 ~/.orchestra/repos/<hash>/orchestra.db "select type from events"`, file transcript và `git log orchestra/*`.
- **G1:** `orchestra run "<task mẫu>"` trên sample-repo, đi trọn vòng như mô tả ở §3; sau đó `git status` của repo chính sạch và nhánh `orchestra/<task-id>` chứa kết quả. Lặp lại qua Claude Code CLI với `orchestra-mcp` (`claude mcp add orchestra -- orchestra-core mcp`).
- **E2E tự động:** `pnpm --filter e2e test` với 3 mock-agent, đủ các kịch bản lỗi ở §13.
- **G2–G4:** checklist thủ công trên IDE thật + test tự động (`@vscode/test-electron`, IntelliJ Platform test framework). Kiểm tra khói hằng đêm đã bỏ (P4: G4 định nghĩa lại là một lần chạy thật theo checklist).

## 7. Bước đầu tiên sau khi duyệt

Thực hiện P0.1 → P0.3 ngay trong `C:\Users\kuon\code\orchestra-ext` (`git init`, scaffold, protocol, store), lưu bản kế hoạch này vào `docs/plan.md` trong repo để theo dõi tiến độ theo từng mã task.
