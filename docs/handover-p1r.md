# Bàn giao P1.R: Kết quả Hardening R1–R5 & Rà soát sau triển khai

Tài liệu này nối tiếp `docs/handover-p1b.md` (dừng ở HEAD `6576f5f`, trước P1.R). Nó ghi nhận những gì đợt hardening R1→R5 đã làm, kết quả rà soát lại mã nguồn sau khi làm (scope `2eb7b31..HEAD` + working tree), và các việc còn lại trước Task 24 / cổng G1.

---

## 1. Trạng thái hiện tại

- **HEAD commit (sau R5 Task 2 + R6 Important):** `7088857` (`fix(recovery): verify process before kill; block on dirty worktree`).
- **Working tree:** sạch sau commit docs này (handover + plan R6).
- **Đã xong kể từ bản nháp handover trước:**
  - R5 Task 2 — ca 10 G1 e2e qua CLI (`0e98ee4`); harness `defaultMode: 'ask'`, guard mock-only, poll branch cleanup.
  - R6 Important — fail-closed permissions (`390017c`); lock port 0 + token verify (`c4caeff`); deny nested/newline/`$()` (`9b0b4df`); recovery I4/I5 (`7088857`).
- **Kiểm tra gần nhất (subset R6 + policy/rpc/config/recovery):** 8 files / **171 passed**.
- **Cảnh báo e2e:** không chạy full `pnpm test` / ca 10 nếu bỏ mock guard — agent thật tốn API.

### Bảng tiến độ P1.R

| Đợt | Nội dung | Commits | Trạng thái |
| :--- | :--- | :--- | :--- |
| **R1** | Bảo mật lệnh (C1, C2) | `8783eb8`, `65a498a`, `a83fda1` | Xong; R6 đóng bypass còn lại |
| **R2** | Core lock & RPC (C0, C3, C4, I9) | `38fd349`, `66ff089`, `0b16dd5` | Xong; R6 siết port 0 + token |
| **R3** | Engine & Recovery (I1–I8) | `c847dd9`… + `7088857` (I4/I5) | I4/I5 Important đã làm trong R6 |
| **R4** | CLI prompt & resiliency (I10) | `577490a`, `a33114f`, `e13e8b1` | Xong |
| **R5** | E2E hardening (I11) | `5a9d5ce` + `0e98ee4` (Task 2 G1) | Task 1+2 xong |
| **R6** | Important hardening | `390017c`, `c4caeff`, `9b0b4df`, `7088857` | 4/4 Important xong |

Plan chi tiết từng đợt: `docs/superpowers/plans/2026-10-29-p1r-r{1..5}-*.md`.

---

## 2. Những gì đã được sửa (đối chiếu `handover-p1b.md` §2)

| Mã | Vấn đề | Cách đã sửa | Vị trí chính |
| :--- | :--- | :--- | :--- |
| C0 | Payload JSON `null` làm sập RPC | Kiểm tra object, trả `-32600`; bọc try/catch toàn handler | `rpc/server.ts` |
| C1 | Bypass deny bằng cú pháp shell | `extractLeafCommands` (tách `&& \|\| ; \| &`, bóc `sh/bash/cmd -c`, `env`, chuẩn hoá `rm -fr`, `git -c`); deny nếu **bất kỳ** leaf khớp; allowCommands chỉ áp cho lệnh không có cú pháp shell | `policy/command-match.ts`, `policy/permission-broker.ts` |
| C2 | Broker bỏ qua config permissions | `getRules()` đọc `configService.get()` mỗi lần quyết định | `rpc/serve.ts`, `cli/run-once.ts` |
| C3 | Recovery chạy trước khi giữ lock | `acquireCoreLock` lên đầu `runServe` (port 0 = đang khởi động), `updateCoreLock` sau khi bind | `rpc/serve.ts`, `rpc/lock.ts` |
| C4 | Ghi đè/xoá nhầm lock | Thay lock bằng file tạm + `rename`; `releaseCoreLock` kiểm tra pid + token | `rpc/lock.ts` |
| I1 | Budget pause không huỷ run | Pause có `metric`/`budget_exceeded*` → `cancelActiveRuns`; pause thủ công giữ nguyên (theo quyết định Phương án A) | `orchestrator/engine.ts` |
| I2 | Amend treo / planner thấy code cũ | Planner amend từ `integrationBranch`; amend không thêm subtask → `integrate()`; feedback đi kèm transition payload | `engine.ts`, `planner.ts` |
| I3 | Recovery bỏ rơi in_review/approved | Task `running` khi recover gọi `engine.resumeTask` (review lại, merge, integrate) | `recovery.ts`, `serve.ts` |
| I5 | Recovery không phát `run.ended` | Phát `run.ended` qua publisher | `recovery.ts` |
| I6 | Clean worktree nuốt lỗi stash | Stash lỗi → ném lỗi; checkout `-f` về nhánh subtask trước khi reset | `workspace-manager.ts` |
| I7 | Task controls không kiểm tra task cha | Từ chối khi task terminal; skip từ chối `in_progress/in_review/merged` | `engine.ts` |
| I8 | Merge xung đột bỏ repo dở dang; decide không đồng bộ | `abortMerge()` khi merge lỗi; `decideReview` chạy trong keyed mutex | `engine.ts` |
| I9 | Không phân loại client | `clientKind` (`cli`/`ide`/`probe`), auth timeout 5s, `maxPayload` 10MB, `plan.update` bắt buộc `baseVersion`, chặn ref bắt đầu bằng `-` | `rpc/server.ts` |
| I10 | CLI treo/prompt UX | `AbortSignal` cho mọi prompt; phát hiện mất kết nối core; validate lựa chọn review; prompt feedback cho `request_changes`; non-TTY cần `--yes`; `$EDITOR` chạy qua shell | `cli/run.ts`, `cli/prompt.ts`, `rpc/client.ts` |
| I11 | E2E lỏng | Ca 1/4/7/8 siết khẳng định (verify log, 100% merged, đúng 2 lượt schema lỗi, `core_restart`) | `e2e/core/core.test.ts` |
| — | Migration race | Kiểm tra `user_version` bên trong `BEGIN IMMEDIATE` | `store/migrate.ts` |

---

## 3. Kết quả rà soát sau hardening

Phân loại: **Important** = nên sửa trước G1; **Minor** = có thể dồn vào nợ kỹ thuật.

### 3.1. R1 — Policy

1. **[Important] Deny list còn bypass được qua wrapper lồng nhau và cú pháp chưa tách.**
   - `env X=1 sh -c "git push"`: `unwrapSubshell` với `env` trả về nhiều token nên `extractLeafCommands` không đệ quy tiếp → leaf là `sh -c "git push"`, không khớp `git push *` (`command-match.ts:250-258`).
   - Chưa tách: xuống dòng (`\n`), `$(...)`, backtick, `bash -xc`/`-ec` gộp cờ khác, `pwsh -c`/`powershell -Command`, `xargs`, `nohup`, `sudo`, `time`, `nice`, `exec`, `command`.
   - Đã xác minh bằng cách gọi `explain()` trực tiếp với deny `git push *`: `sh -c "git push"` → deny ✅; còn `env X=1 sh -c "git push"`, `npm test⏎git push`, `echo $(git push)`, `bash -xc "git push"` → đều `ask / needs_user`.
   - Hệ quả: không bị **auto-allow** (vì `hasShellSyntax` hoặc không khớp allow list) nhưng deny cứng bị hạ xuống **hỏi người dùng**.
   - Hướng sửa: sau `unwrapSubshell` luôn đệ quy khi exe thay đổi; tách thêm `\n`; với `$(`/backtick → deny hoặc tách nội dung; bổ sung danh sách wrapper.
2. **[Important] Broker dùng config chưa validate.** `loadConfig` vẫn trả `merged` khi `validateConfig` lỗi (chỉ ghi `errors`, `config/load.ts:129-150`), và không nơi nào chặn theo `errors`. Từ khi R1 nối `getRules()`, giá trị sai kiểu (vd. `denyCommands: "git push"`) sẽ làm `explain` ném `TypeError`; `defaultMode` không hợp lệ âm thầm thành `ask`. Hướng sửa: nếu phần `permissions` không hợp lệ → fail-closed về `DEFAULT_CONFIG.permissions` và log lỗi.
3. **[Minor]** Nhánh `terminal` trong `explain` tính lại `isAlwaysAllowed` dù đã return ở trên (`permission-broker.ts:146-147`) — mã chết.

### 3.2. R2 — Lock & RPC

1. **[Important] Thay lock stale chưa loại trừ lẫn nhau.** `rename` chỉ đảm bảo nội dung nguyên tử; hai core cùng thấy lock stale sẽ cùng `rename` và cùng tiếp tục (`lock.ts:195-212`). Hướng sửa: sau `rename` đọc lại và so token, thua thì thoát; hoặc dùng file mutex tạo bằng `wx`.
2. **[Important] `serve --port N` mở lại race C3.** Lock ghi `port: N` trước khi server bind; core thứ hai probe N không phản hồi (core đầu đang recovery) → coi là stale và chiếm lock. Chỉ trường hợp `port 0` mới được chờ. Hướng sửa: luôn ghi `port: 0` (hoặc trường `state: 'starting'`) cho tới khi bind xong.
3. **[Minor]** `updateCoreLock` read-modify-write không kiểm tra owner; file `core.lock.tmp.*` mồ côi nếu crash giữa chừng.
4. **[Minor]** `clientKind` lấy từ params không validate theo enum (`server.ts`), giá trị lạ bị ép kiểu.

### 3.3. R3 — Engine & Recovery

1. **[Important] I4 chưa làm.** `recovery.ts` vẫn `isAlive(pid)` → `killTree(pid)` không kiểm tra command line / thời điểm khởi tạo. Plan R3 Task 1 có ghi I4 trong tiêu đề nhưng không có bước thực hiện.
2. **[Important] I5 mới làm một phần.** Recovery vẫn ghi DB trực tiếp: `store.runs.update` và `store.subtasks.update(..., { state: 'ready' })` (không qua `TaskService`, không có `subtask.state_changed`). Ngoài ra khi `cleanWorktreeToCommit` lỗi (fail-closed), subtask vẫn được đặt `ready` → sẽ chạy lại trên worktree bẩn. Nên chuyển sang `blocked` khi clean lỗi.
3. **[Minor]** `reassignSubtask` với subtask không `blocked` (kể cả `in_progress`, `merged`) âm thầm đổi `assignedAgent`, không có tiền điều kiện.
4. **[Minor]** `skipSubtask` khi task `paused` vẫn gọi `tick()` + `integrate()`; cần xác nhận integrator từ chối sạch ở trạng thái `paused`.
5. **[Minor]** `run.ended` trong recovery dùng `Date.now()` thay vì clock; recovery dọn nhánh plan với prefix cứng `orchestra/` (có từ trước).

### 3.4. R4 — CLI

1. **[Minor] Prompt bị abort được hiểu là "mặc định".** `promptLine` trả `''` khi abort → `approvePlanFlow` coi là `y` và gọi `plan.approve`; `decideReviewFlow` coi là `keep_branch` và gọi `review.decide` sau khi task đã kết thúc → lỗi RPC thừa trên stderr ("plan flow failed"). Cần kiểm tra `signal.aborted` ngay sau `promptLine`.
2. **[Minor] Non-TTY ở step mode phát hiện muộn.** CLI chỉ huỷ task khi tới bước duyệt plan — planner đã tốn token. Nên kiểm tra `!stdin.isTTY && !yes && mode !== 'auto'` trước `task.create`.
3. **[Minor]** `connectOrSpawn` chỉ chờ `port: 0` 3 giây; nếu recovery lâu hơn, client spawn thêm một core (core này thoát mã 3) rồi poll tới timeout 10s.

### 3.5. Harness E2E

- **[Important]** `e2e/helpers/core-harness.ts:115` ghi `permissions.defaultMode: 'allow'` — giá trị không hợp lệ theo schema (`ask | allow_listed | read_only`). Hiện chạy được chỉ vì config lỗi không bị chặn (§3.1.2). Sửa thành `'ask'` hoặc `'allow_listed'` cùng lúc với việc fail-closed config.

### 3.6. R5 Task 2 — Ca 10 (chưa commit)

Ca `10 G1 full lifecycle via CLI orchestra run` trong working tree: **FAIL (timeout 120s)** và **chạy agent thật**.

**[Critical] Tiến trình CLI `orchestra run` con không dùng cấu hình mock.** Output của CLI trong lần chạy:
```
run started (agent claude, mode read_only)         ← planner thật, không phải mock-claude
usage: cost=$0.4826404
subtask S1: ready -> in_progress (assigned to codex)   ← codex thật (model gpt-5.6-sol)
run ended: failed - other: session/prompt failed: Internal error   (×2)
subtask S1: in_progress -> failed
orchestra run: core connection closed unexpectedly (1006: no reason)
```
Worktree nằm dưới `ORCHESTRA_HOME` của harness (`<home>\repos\<hash>\worktrees\...`), nghĩa là đúng home, nhưng roles/agents lại rơi về mặc định (`claude`/`codex`). **Chưa xác định nguyên nhân gốc.** Các giả thuyết cần kiểm tra:
- (a) CLI không kết nối vào core của harness mà tự spawn core mới (`connectOrSpawn` mặc định dùng `DEFAULT_MAIN_PATH serve`), và core mới không nạp được `.orchestra/orchestra.config.json` của repo (trust của repo agents? lỗi validate? khác biệt đường dẫn repo dẫn tới khác hash?).
- (b) CLI kết nối đúng core nhưng `task.create` không mang `plannerAgent`/roles nên core resolve sang agent builtin.

Debug thì **phải ngăn agent thật trước**: chạy CLI con với `PATH` đã lọc bỏ `claude`/`codex`, hoặc thêm vào harness một chốt chặn fail-fast khi có `run.started` với agent không phải `mock-*`. Chốt chặn này nên giữ lại vĩnh viễn trong harness e2e.

Các vấn đề khác cần sửa trước khi commit:
1. `keepBranches: false` đặt trong `orchestration` — sai chỗ, phải là `git.keepBranches`; harness hiện cứng `git: { keepBranches: true }` nên cần thêm option `git` cho `startCoreHarness`. Với cấu hình hiện tại, khẳng định "nhánh `-S*` đã bị xoá" không phản ánh đúng ý đồ.
2. Tìm nhánh tích hợp bằng `!b.includes('-S')` dễ vỡ (có thể khớp nhánh `-plan` còn sót). Nên lấy `taskId` (từ output CLI hoặc `task.list`) và khẳng định đúng danh sách `['main', 'orchestra/<taskId>']`.
3. Chưa khẳng định đủ "G1 shape": verify thực sự chạy (`integration.result` scope `command`), có cả `mock-claude` và `mock-codex` được dùng, có vòng `request_changes → approve`, working tree repo chính sạch.
4. Còn log debug `process.stderr.write('[OUT] ...')`/`'[ERR] ...'` — gỡ trước khi commit (chỉ in khi fail qua message của `expect`).
5. `import()` động trong thân test không khớp phong cách file — chuyển lên import đầu file.

---

## 4. Việc tiếp theo (theo thứ tự)

1. **R5 Task 2 + R6 Important: đã xong** trên `main` (`0e98ee4`…`7088857`). Plan: `docs/superpowers/plans/2026-10-29-p1r-r6-important-hardening.md`.
2. **Các mục Minor** (§3): gom nợ kỹ thuật, làm khi chạm file liên quan (mã chết broker, `updateCoreLock` RMW, `clientKind` enum, `reassignSubtask` precondition, log debug e2e, v.v.).
3. **Tiếp lộ trình** `handover-p1b.md` từ Task 24 / cổng G1 (sau khi xác nhận Minor không chặn G1).
4. **Ngoài lề phục vụ:** kiểm tra core orphan từ unit test `serve` (idle timeout khi chưa có client) nếu còn thấy tiến trình `main.ts serve` sót trong Temp.

## 5. Quy tắc & lệnh

Giữ nguyên `handover-p1b.md` §7: SDD từng gói, TDD bắt buộc, dùng mô hình mạnh nhất cho code + review ở các gói bảo mật/lock/engine.

```bash
pnpm typecheck
pnpm lint
pnpm test                               # toàn bộ (~4 phút, gồm e2e)
pnpm --filter @orchestra/e2e test       # riêng e2e
npx vitest run e2e/core/core.test.ts -t "10 G1"   # riêng ca 10
```
