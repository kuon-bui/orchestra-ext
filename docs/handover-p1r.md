# Bàn giao P1.R: Kết quả Hardening R1–R5 & Rà soát sau triển khai

Tài liệu này nối tiếp `docs/handover-p1b.md` (dừng ở HEAD `6576f5f`, trước P1.R). Nó ghi nhận những gì đợt hardening R1→R5 đã làm, kết quả rà soát lại mã nguồn sau khi làm (scope `2eb7b31..HEAD` + working tree), và các việc còn lại trước Task 24 / cổng G1.

> **Đã có bản bàn giao mới hơn: `docs/handover-p2.md`** (trạng thái tới `3a6f271`, 2026-11-03). Tài liệu này giữ làm lịch sử; §4 mục 5–6 dưới đây đã được đính chính.

---

## 1. Trạng thái hiện tại

- **HEAD commit (sau R7 review fixes):** `bdfb9bd` (`fix(policy,rpc): address review findings for control keywords, quote nesting, and claim race`).
- **Working tree:** sạch sau commit cập nhật handover.
- **Đã xong kể từ bản nháp handover trước:**
  - R5 Task 2 — ca 10 G1 e2e qua CLI (`0e98ee4`); harness `defaultMode: 'ask'`, guard mock-only, poll branch cleanup.
  - R6 Important — fail-closed permissions (`390017c`); lock port 0 + token verify (`c4caeff`); deny nested/newline/`$()` (`9b0b4df`); recovery I4/I5 (`7088857`).
  - R7 Sửa lỗi review R6 — typecheck (`0949229`), bảo mật config permissions (`6995d74`), công bố port lock (`ba8f924`), claim mutex stale lock (`9c45d5a`), recovery PID start-time & fail-closed (`bfa255f`), đóng deny bypass & safety net (`861bdbe`), sửa review R7 (`bdfb9bd`).
- **Kiểm tra gần nhất:** `pnpm typecheck` **SẠCH**; `pnpm lint` **SẠCH**; unit core `packages/core` 59 files / **917 passed**, 3 skipped.
- **Cảnh báo e2e:** không chạy full `pnpm test` / ca 10 nếu bỏ mock guard — agent thật tốn API.
- **Lưu ý đọc §3.1–§3.6:** đó là kết quả rà soát **trước** R5 Task 2/R6/R7. Các mục Important ở đó đã được R5/R6/R7 xử lý hoàn tất (xem bảng tiến độ); §3.6 mô tả ca 10 khi còn chưa commit, đã sửa ở `0e98ee4`. Mục Minor vẫn còn hiệu lực.

### Bảng tiến độ P1.R

| Đợt | Nội dung | Commits | Trạng thái |
| :--- | :--- | :--- | :--- |
| **R1** | Bảo mật lệnh (C1, C2) | `8783eb8`, `65a498a`, `a83fda1` | Xong; R6 & R7 đóng bypass còn lại |
| **R2** | Core lock & RPC (C0, C3, C4, I9) | `38fd349`, `66ff089`, `0b16dd5` | Xong; R6 & R7 siết lock claim + token |
| **R3** | Engine & Recovery (I1–I8) | `c847dd9`… + `7088857`, `bfa255f` | Xong; I4/I5 hoàn thiện trong R6 & R7 |
| **R4** | CLI prompt & resiliency (I10) | `577490a`, `a33114f`, `e13e8b1` | Xong |
| **R5** | E2E hardening (I11) | `5a9d5ce` + `0e98ee4` (Task 2 G1) | Task 1+2 xong |
| **R6** | Important hardening | `390017c`, `c4caeff`, `9b0b4df`, `7088857` | Đã commit; các phát hiện review đã giải quyết ở R7 |
| **R7** | Sửa lỗi review R6 (§3.7) | `0949229`…`bdfb9bd` | **Đã hoàn thành 6/6 task + review fixes** |

Plan chi tiết từng đợt: `docs/superpowers/plans/2026-10-29-p1r-r{1..7}-*.md`.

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
3. **[Minor - Đã sửa ở cf0b3c6]** Nhánh `terminal` trong `explain` tính lại `isAlwaysAllowed` dù đã return ở trên (`permission-broker.ts:146-147`) — mã chết. Đã gỡ bỏ tính toán thừa.

### 3.2. R2 — Lock & RPC

1. **[Important] Thay lock stale chưa loại trừ lẫn nhau.** `rename` chỉ đảm bảo nội dung nguyên tử; hai core cùng thấy lock stale sẽ cùng `rename` và cùng tiếp tục (`lock.ts:195-212`). Hướng sửa: sau `rename` đọc lại và so token, thua thì thoát; hoặc dùng file mutex tạo bằng `wx`.
2. **[Important] `serve --port N` mở lại race C3.** Lock ghi `port: N` trước khi server bind; core thứ hai probe N không phản hồi (core đầu đang recovery) → coi là stale và chiếm lock. Chỉ trường hợp `port 0` mới được chờ. Hướng sửa: luôn ghi `port: 0` (hoặc trường `state: 'starting'`) cho tới khi bind xong.
3. **[Minor - Đã sửa ở cf0b3c6]** `updateCoreLock` read-modify-write không kiểm tra owner; file `core.lock.tmp.*` mồ côi nếu crash giữa chừng. Đã thêm hàm `cleanOrphanTmpLocks` tự động dọn tmp lock mồ côi (PID đã chết hoặc quá hạn) khi acquire/release lock.
4. **[Minor - Đã sửa ở cf0b3c6]** `clientKind` lấy từ params không validate theo enum (`server.ts`), giá trị lạ bị ép kiểu. Đã kiểm tra chặt theo `'cli' | 'ide' | 'probe'`.

### 3.3. R3 — Engine & Recovery

1. **[Important] I4 chưa làm.** `recovery.ts` vẫn `isAlive(pid)` → `killTree(pid)` không kiểm tra command line / thời điểm khởi tạo. Plan R3 Task 1 có ghi I4 trong tiêu đề nhưng không có bước thực hiện.
2. **[Important] I5 mới làm một phần.** Recovery vẫn ghi DB trực tiếp: `store.runs.update` và `store.subtasks.update(..., { state: 'ready' })` (không qua `TaskService`, không có `subtask.state_changed`). Ngoài ra khi `cleanWorktreeToCommit` lỗi (fail-closed), subtask vẫn được đặt `ready` → sẽ chạy lại trên worktree bẩn. Nên chuyển sang `blocked` khi clean lỗi.
3. **[Minor - Đã sửa ở c5e01ab]** `reassignSubtask` với subtask không `blocked` (kể cả `in_progress`, `merged`) âm thầm đổi `assignedAgent`, không có tiền điều kiện. Đã chặn các trạng thái `in_progress`, `in_review`, `merged`, `skipped` với lỗi `InvalidState`.
4. **[Minor - Đã sửa ở c5e01ab]** `skipSubtask` khi task `paused` vẫn gọi `tick()` + `integrate()`. Đã kiểm tra `task.state !== 'paused'` trước khi gọi `tick()` và `integrate()`.
5. **[Minor - Đã sửa ở c5e01ab]** `run.ended` trong recovery dùng `Date.now()` thay vì clock; recovery dọn nhánh plan với prefix cứng `orchestra/` (có từ trước). Đã hỗ trợ truyền `clock` và `branchPrefix` vào `RecoveryOptions`.

### 3.4. R4 — CLI

1. **[Minor - Đã sửa ở 207314e]** Prompt bị abort được hiểu là "mặc định". `promptLine` trả `''` khi abort → `approvePlanFlow` coi là `y` và gọi `plan.approve`; `decideReviewFlow` coi là `keep_branch` và gọi `review.decide` sau khi task đã kết thúc. Đã kiểm tra `signal?.aborted` ngay sau mọi lời gọi `promptLine`.
2. **[Minor - Đã sửa ở 207314e]** Non-TTY ở step mode phát hiện muộn. CLI chỉ huỷ task khi tới bước duyệt plan — planner đã tốn token. Đã kiểm tra `!stdin.isTTY && !yes && mode !== 'auto'` trước `task.create` và thoát ngay với mã 2.
3. **[Minor - Đã sửa ở 207314e]** `connectOrSpawn` chỉ chờ `port: 0` 3 giây; nếu recovery lâu hơn, client spawn thêm một core. Đã nâng thời gian chờ port 0 lên tới `Math.min(timeoutMs, 10_000)`.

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

### 3.7. Review R6 (`390017c..7088857`) — giao cho R7

Rà soát ngày 2026-10-29 tại HEAD `1f56004`. Toàn bộ đã được giải quyết triệt để trong đợt **R7** (`0949229`…`bdfb9bd`).

| Mã | Mức | Vấn đề | Vị trí | Trạng thái R7 |
| :--- | :--- | :--- | :--- | :--- |
| R6-1 | **Critical** | `pnpm typecheck` đỏ: `setSubtaskReady/Blocked` trả `Promise<SubtaskRecord>` không gán được cho `Promise<void>`; fake `WorkspaceManager` cast thiếu `unknown`. R6 được commit khi chưa chạy typecheck. | `rpc/serve.ts:131-132`, `orchestrator/recovery.test.ts:438` | **Đã sửa** (`0949229`, Task 1) |
| R6-2 | **Critical (bảo mật)** | Repo permissions sai kiểu → `repoConfig.permissions = DEFAULT_CONFIG.permissions` rồi `deepMerge` **đè permissions của home**. Đã tái hiện: home `read_only` / `network: deny` / deny thêm `npm publish *` + repo `defaultMode: "allow"` → effective `ask` / `network: ask` / allow `npm run *` / mất `npm publish *`. Repo không tin cậy có thể cố ý viết sai để nới quyền (vi phạm spec §12). Phụ: bước 4 đẩy lỗi ngoài permissions hai lần. | `config/load.ts:104-125, 142-165` | **Đã sửa** (`6995d74`, Task 2) |
| R6-3 | **Important (hồi quy)** | Lock luôn ghi `port: 0` khi acquire, nhưng `runServe` chỉ `updateCoreLock` khi `server.port !== port` → với `serve --port N` lock kẹt `port: 0` mãi; client không kết nối được, core thứ hai bị coi là "đang chạy". Chưa có test cho `--port N`. | `rpc/serve.ts:180-182` | **Đã sửa** (`ba8f924`, Task 3) |
| R6-4 | Important | Thay lock stale vẫn không loại trừ lẫn nhau: `assertOwnsCoreLock` đọc lại ngay sau `rename`, nên A rename→A đọc OK→B rename→B đọc OK → hai core cùng chạy recovery. Test R6 chỉ giả lập "token trên đĩa khác", không giả lập hai tiến trình đan xen. | `rpc/lock.ts:165-199` | **Đã sửa** (`9c45d5a` & `bdfb9bd`, Task 4 + review fix) |
| R6-5 | Important | `isOrchestraRunProcess` dùng `wmic` (đã bị gỡ ở Windows 11 24H2+, **máy dev hiện tại không có**) và `/proc` (không có trên macOS) → trả `false` → recovery **không bao giờ kill** agent mồ côi trên hai nền tảng này. Không kiểm tra thời điểm tạo tiến trình (mối lo gốc của I4 là PID tái sử dụng); marker `'orchestra'` quá rộng; agent do user cấu hình không bao giờ khớp. | `util/process-tree.ts:14-49` | **Đã sửa** (`bfa255f`, Task 5) |
| R6-6 | Important | PID sống nhưng không xác minh được → chỉ log rồi vẫn clean worktree + `ready` → run mới chạy chung worktree với tiến trình cũ còn sống. Phải fail-closed: không clean, `blocked`. | `orchestrator/recovery.ts:82-126` | **Đã sửa** (`bfa255f`, Task 5) |
| R6-7 | Important | Deny list còn bypass (đã tái hiện, đều ra `ask` thay vì `deny`): `echo "$(git push)"`, backtick trong nháy kép, `sudo -u root git push`, `nice -n 10 …`, `exec -a x …`, `timeout 10 …`, `<(…)`, `(git push)`, `{ git push; }`, `if …; then git push; fi`. Không có ca nào bị auto-allow. | `policy/command-match.ts` (`extractSubstitutions`, `unwrapSubshell`) | **Đã sửa** (`861bdbe` & `bdfb9bd`, Task 6 + review fix) |
| R6-8 | Minor | Handover §1/§3 ghi R6 "4/4 xong" và liệt kê lại các Important đã sửa như còn mở; §3.6 mô tả ca 10 đã lỗi thời. Đã ghi chú tạm ở §1; R7 cập nhật lại khi xong. | `docs/handover-p1r.md` | **Đã cập nhật xong** |

Các điểm R6 đã làm đúng (không cần sửa): newline tách lệnh; đệ quy sau `env`/`sudo` nhiều token; `bash -xc`/`-o pipefail -c`, `pwsh -Command`, `cmd /c`, `xargs`; chuyển subtask qua `TaskService` có event `subtask.state_changed` (`in_progress → ready|blocked` hợp lệ theo `SUBTASK_TRANSITIONS`); harness e2e `defaultMode: 'ask'` + guard agent mock.

---

## 4. Việc tiếp theo (theo thứ tự)

1. **R5 Task 2 + R6 Important + R7 Review Fixes: đã hoàn tất** trên `main` (`0e98ee4`…`bdfb9bd`).
2. **Task 24 (Codex via ACP): đã hoàn tất** (`98f94e1`…`dc0671c`). Đã kiểm chứng health check, auth hints, transcript fixtures & UpdateMapper cho cả Codex và Claude; quyết định kiến trúc đã lưu trong `docs/decisions.md`.
3. **Task 25 (orchestra-mcp): đã hoàn tất.** Đã triển khai `packages/core/src/mcp/` (server MCP, 11 công cụ tương tác theo spec §11, định dạng dữ liệu, xử lý lỗi an toàn chặn `merge`), lệnh `orchestra mcp` qua stdio transport, bộ test tích hợp in-process và tài liệu hướng dẫn cấu hình `docs/usage-mcp.md`.
4. **Các mục Minor** (§3): **Đã hoàn tất dọn toàn bộ 9 mục nợ kỹ thuật** (`cf0b3c6`, `c5e01ab`, `207314e`, `b262f45`).
5. **Đóng gói SEA: đã hoàn tất. Cổng G1: CHƯA đạt** — hai ca dưới đây chỉ chạy với mock agent; G1 theo `roadmap.md` §3/§6 cần Claude + Codex thật (đính chính 2026-11-03, xem `handover-p2.md` §3.1).
   - Đóng gói SEA (`pnpm run build:sea`): Tạo `dist/sea/orchestra-core.exe` (93.4 MB, Node 25 SEA bundle nhúng sẵn migrations và prompts templates), kiểm tra các lệnh con `version`, `--help`, `mcp --help` chạy hoàn hảo.
   - E2E mock cho G1 (test hồi quy, không thay cho G1 thật):
     - CLI `orchestra run` (Ca 10 e2e): 2 agent mock song song, review-fix, tích hợp verify lệnh, kết thúc `keep_branch` sạch sẽ.
     - Trợ lý AI chat qua `orchestra-mcp` (Ca 11 e2e): Điều phối trọn vòng đời G1 qua giao thức MCP stdio với các công cụ chuẩn.
6. **P2 Giao diện IDE (VS Code & Web UI dùng chung): đã làm một phần, đang TẠM DỪNG cho tới khi G1 đạt** (đính chính 2026-11-03; phần còn thiếu ở `handover-p2.md` §3.3).
   - `packages/web-ui` (P2.1): Web UI dùng chung với `HostBridge` (`createVsCodeBridge`, `createIntelliJBridge`, `createMockBridge`), Zustand state store, 7 màn hình chuẩn theo spec §10, i18n Anh-Việt, và bản đóng gói static HTML/JS/CSS (`pnpm run build:web`).
   - `packages/vscode` (P2.2): Extension VS Code & Antigravity IDE (`orchestra-vscode`), Activity Bar webview (`orchestra.board`), `orchestra-git:` virtual diff provider, status bar indicator, lệnh `orchestra.connectChatHosts` cài đặt CLI shim và cấu hình MCP, cùng Copilot chat participant `@orchestra` (tự thích ứng an toàn khi không có Chat API). Bundle extension bằng esbuild (`pnpm run build:vscode`).

## 5. Quy tắc & lệnh

Giữ nguyên `handover-p1b.md` §7: SDD từng gói, TDD bắt buộc, dùng mô hình mạnh nhất cho code + review ở các gói bảo mật/lock/engine.

```bash
pnpm typecheck
pnpm lint
pnpm test                               # toàn bộ (~4 phút, gồm e2e)
pnpm --filter @orchestra/e2e test       # riêng e2e
npx vitest run e2e/core/core.test.ts -t "G1"     # cả 2 ca G1 (CLI & MCP)
pnpm run build:sea                      # đóng gói SEA binary
pnpm run build:web                      # đóng gói Web UI
pnpm run build:vscode                   # đóng gói VS Code extension
```
