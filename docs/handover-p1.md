> **LƯU Ý QUAN TRỌNG (2026-10-29):** Tài liệu này đã **lỗi thời từ mục 1–3** do Task 18 → 23 đã hoàn thành và commit tại HEAD `6576f5f`. Vui lòng xem tài liệu bàn giao mới nhất và đầy đủ tại [`docs/handover-p1b.md`](./handover-p1b.md).

# Handover — Orchestra, giữa P1 (2026-10-28)

Tài liệu cho agent tiếp nhận làm nốt P1 (Task 18 → Task 25, dừng ở cổng G1). Đọc hết file này trước khi mở code. File này **bổ sung** `docs/handover.md` (viết sau P0, vẫn đúng về môi trường, quy trình và nợ kỹ thuật P0); không thay thế nó.

## 1. Trạng thái

- Nhánh `main`, HEAD = `4de1b4d`, repo cục bộ, chưa có remote. **Cây làm việc đang bẩn**: ba file sửa dở chưa commit (xem mục 2). Không `git reset`/`checkout` các file đó khi chưa đọc mục 2.
- P1 đã làm xong và qua review độc lập: **Task 11–17**. **Task 18 đang dở** giữa vòng sửa 1. Task 19–25 chưa bắt đầu. Chưa đạt G1.
- Lần chạy kiểm tra đầy đủ cuối cùng được báo cáo (ở commit `b80413c`, trước vòng sửa): `pnpm typecheck && pnpm lint && pnpm test` xanh, 856 test qua, 3 bỏ qua có chủ đích trên Windows. **Sau đó hai commit sửa đã vào và chưa ai chạy lại toàn bộ test.** Lần kiểm tra mới nhất của tôi: `pnpm typecheck` **đang lỗi** (xem mục 2).
- Việc chưa được người dùng yêu cầu thì không làm: không push, không tạo remote, không chạy agent thật tốn tiền (xem mục 8).

| Task | Nội dung | Commit | Review |
|---|---|---|---|
| 11 | Config: nạp, siết quyền, trust, watcher | `8d483b0`, `b17a7e6` | sạch sau 1 vòng sửa |
| 12 | TaskService + máy trạng thái, migration 002 | `ed36954` | sạch |
| 13 | ContextBuilder, prompt, trích kết quả | `9c9932f`, `1382ba6`, `7fe8b66` | sạch sau 2 vòng |
| 14 | Planner, plan-validate, migration 003 | `8328e53`, `0c66cbf` | sạch sau 1 vòng |
| 15 | AgentRegistry theo config + Scheduler | `f1f57e1`, `05e489a` | sạch sau 1 vòng |
| 16 | Engine + luồng implement, migration 004 | `1231edd`, `69a4500`, `600e37a`, `c067c9f`, `7f453a5`, `53e787b` | sạch sau 2 vòng |
| 17 | ReviewEngine, migration 005 | `201ae23`, `47115c7` | sạch sau 1 vòng |
| 18 | Integrator + verify runner, migration 006 | `3312a4e`, `19d854e`, `9ead360`, `b80413c`, `496ddaa`, `4de1b4d` + WIP | **chưa xong** |

Migration hiện có: `001`–`006`, đánh số liền, được nhúng vào SEA tự động qua `readMigrations`.

## 2. Việc dang dở: Task 18, vòng sửa 1/5

Review Task 18 (`.superpowers/sdd/plan/review-47115c7..b80413c.diff`) kết luận "cần sửa": spec ❌, 3 lỗi Important. Implementer (mô hình mạnh nhất) đang sửa thì chạm giới hạn phiên API. Hiện trạng từng mục:

| # | Lỗi | Trạng thái |
|---|---|---|
| I1 | Sửa xung đột commit cả dấu `<<<<<<<` hoặc không đổi gì mà vẫn coi là đã giải | **Xong**, commit `4de1b4d` (kèm: `base_commit` chỉ đặt sau khi merge commit tạo xong; gặp `MERGE_HEAD` còn sót thì kết thúc merge). Chưa re-review. |
| I3 | Output verify không xuống dòng làm tràn bộ nhớ (chỉ file bị chặn 8 MiB) | **Xong**, commit `496ddaa` (kèm: tên log verify không trùng giữa các vòng tích hợp). Chưa re-review. |
| I2 | `verify` do **plan** viết ở chế độ `auto` chạy mà không ai duyệt (spec §12 dòng 829 nói "sau khi người dùng duyệt"; `denyCommands` so khớp cả dòng nên `npm test && rm -rf ~` lọt qua) | **Dở, chưa commit.** Sửa trong `orchestrator/integrator.ts`, `policy/command-match.ts`, `policy/permission-broker.ts` (đã thêm verdict `unapproved_plan_verify` ở broker, dòng ~395). **Lỗi biên dịch còn lại:** `integrator.ts(240,76): TS2322` — chuỗi `'unapproved'` không gán được cho kiểu `"passed"|"failed"|"denied"|"untrusted"|"stopped"`; cần thêm giá trị kết quả tương ứng (ví dụ `'unapproved'`) vào kiểu, hoặc ánh xạ lại. **Chưa có test** cho cổng này. |
| minor | `orchestra trust` in ra đúng các lệnh verify đang được duyệt | **Chưa rõ.** `cli/trust.ts` có vẻ chưa in danh sách lệnh (chỉ thấy dòng `Approved trust for agent …`). Kiểm tra và làm nếu thiếu. |

**Quy tắc đã chốt cho I2 (điều controller đã ra lệnh cho implementer, hãy hoàn thành đúng như vậy):**
- Chỉ áp ở `task.mode === 'auto'` **và** nguồn là verify của plan. Lệnh chỉ được chạy khi (a) không chứa ký tự/toán tử shell (`&&`, `||`, `;`, `|`, `&`, `>`, `<`, dấu backtick, `$(`, ngoặc, xuống dòng) **và** (b) khớp `permissions.allowCommands` *như một lệnh* (glob tiền tố không được nuốt đuôi `&& …`).
- Không đạt → task sang `awaiting_user_review` với cờ `verifyBlocked: 'unapproved_plan_verify'` + gợi ý; phát `integration.result` `{ ok:false, reason }`; lưu cờ giống cách đã lưu `untrusted_verify`/`denied_command`.
- Chế độ `step`: người dùng đã duyệt plan nên lệnh chạy (vẫn chịu `denyCommands`).
- Test cần có: auto + lệnh không nằm trong allowCommands → **không spawn tiến trình**; auto + lệnh đơn được phép → chạy; auto + `a && b` → bị chặn dù `a` được phép; step → chạy; trường hợp config repo đặt `verify: []` (thay verify của home mà không cần trust, ép rơi xuống verify của plan).
- Ghi vào `docs/decisions.md`: Task 19 sẽ thêm phân tích lệnh thật; cổng này là mức tối thiểu.

**Để đóng Task 18 (làm theo thứ tự):**
1. Sửa lỗi TS2322, hoàn thành I2 + test, kiểm tra việc in lệnh ở `orchestra trust`. Mỗi commit phải tự qua `pnpm typecheck` (ba commit đầu của Task 18 không đạt điều này; đã ghi là nợ).
2. Chạy `pnpm typecheck && pnpm lint && pnpm test` một lần cuối trước commit; ghi báo cáo vòng sửa (thay đổi, test, lệnh, output) vào cuối `.superpowers/sdd/plan/task-18-report.md`.
3. Tạo gói review phạm vi hẹp: `bash <skill>/scripts/review-package docs/plan.md b80413c HEAD` (FIX_BASE = `b80413c`, đầu mà lần review trước đã thấy), rồi cho reviewer chấm lại **cả ba lỗi Important và các minor đã đưa vào vòng sửa** bằng mẫu `re-review-prompt.md` của skill.
4. Hết vòng thì ghi dòng `Task 18: complete (…)` vào sổ.

Phần minor của Task 18 **đã quyết định để dành** (không làm trong vòng này): `commitAll` của `integrate_fix` có thể commit cả sản phẩm phụ của verify chưa bị ignore (`dist/`, coverage); tiến trình con của verify không bị giết khi core tắt (POSIX `detached`); `integration.result` chưa phát cho kết quả merge (spec §10 dòng 566 có nói); bộ đếm vòng sửa xung đột/`integrate_fix` nằm trong bộ nhớ nên reset khi pause/khởi động lại.

## 3. Việc tiếp theo sau Task 18

Task 19 → 25 trong `docs/plan.md`, dừng ở **cổng G1** (mục 8 của `docs/handover.md`). Brief Task 19 đã tách sẵn ở `.superpowers/sdd/plan/task-19-brief.md`.

| Task | Việc chính |
|---|---|
| 19 | PermissionBroker đầy đủ + BudgetTracker |
| 20 | RpcServer + `core.lock` + một core mỗi repo |
| 21 | Recovery, điều khiển task, quyết định của người dùng, dọn dẹp |
| 22 | CLI `orchestra run` / `status` / `decide` |
| 23 | Bộ test end-to-end của core |
| 24 | Codex qua ACP |
| 25 | `orchestra-mcp` |

Sau Task 25: review toàn nhánh bằng mô hình mạnh nhất, trỏ reviewer vào các dòng `minor (deferred)` và `parked` trong sổ; cuối cùng dùng skill `superpowers:finishing-a-development-branch`.

## 4. Quy trình đang dùng (giữ nguyên)

Skill `superpowers:subagent-driven-development`. Chi tiết P0 ở `docs/handover.md` mục 3; phần bổ sung rút từ P1:

- **Sổ** `.superpowers/sdd/plan/progress.md` (git bỏ qua) là bản đồ phục hồi: dòng đầu nêu plan, mỗi task có dòng `complete`, các dòng `Ruling:`, `carry →`, `minor (deferred)`. Đọc trước, tin sổ và `git log` hơn trí nhớ. Briefs (`task-N-brief.md`), báo cáo (`task-N-report.md`), gói review (`review-<a>..<b>.diff`) nằm cùng thư mục. Hai file hợp đồng `implementer-contract.md`, `reviewer-contract.md` cũng ở đó.
- Brief tách bằng `bash <skill>/scripts/task-brief docs/plan.md N`; gói review bằng `bash <skill>/scripts/review-package docs/plan.md BASE HEAD`. Thư mục skill: `C:/Users/kuon/.claude/plugins/cache/claude-plugins-official/superpowers/7.0.0/skills/subagent-driven-development`. Luôn ghi BASE (`git rev-parse HEAD`) trước khi giao việc.
- Vòng sửa: vòng 1–3 gửi lại cho đúng implementer cũ (`SendMessage`), vòng 4–5 giao implementer mới trên mô hình mạnh hơn; tối đa 5 vòng. Mỗi vòng kết thúc bằng một re-review phạm vi hẹp. Không tự sửa code trong phiên điều phối.
- **ID agent con không sống qua phiên.** Nếu `SendMessage` tới ID cũ không được, giao implementer mới và đưa đường dẫn brief + file báo cáo để nó đọc lại những gì đã thử.
- Chọn mô hình theo độ phức tạp: task tích hợp lớn hoặc nhạy cảm bảo mật (Engine, Integrator, Permission, Rpc) dùng mô hình mạnh nhất cho implementer lẫn reviewer; task nhỏ dùng mô hình tầm trung. **Phiên đã hai lần chạm "session limit" của API** khi dùng mô hình mạnh nhất cho vòng sửa dài: agent dừng, công việc dở được lưu trong cây làm việc, giới hạn tự reset theo giờ (thông báo ghi giờ reset). Khi gặp: kiểm tra `git status`/`git log`, đợi reset rồi `SendMessage` cho agent cũ tiếp tục, nói rõ phần nào đã commit/chưa.
- Reviewer liên tục bắt lỗi thật, nhiều lỗi nằm ở **vòng sửa** chứ không ở bản đầu (Task 13, 15, 16, 17 đều có lỗi mới do chính bản sửa gây ra). Không bỏ re-review.

## 5. Quyết định (ruling) cần biết

Toàn bộ nằm trong sổ (dòng `Ruling:`) và `docs/decisions.md`. Những điều dễ vấp nhất:

- **Chống lỗi trạng thái:** mọi thay đổi trạng thái task/subtask đi qua `TaskService` (trạng thái + sự kiện trong **một** giao dịch, bus chỉ phát sau commit). `RunManager` sở hữu `runs.state`. Dùng `requireTaskState` khi cần chống chạy đua với pause.
- **Mỗi lần xin lại kế hoạch/kết quả sai là một run mới** (RunManager chỉ chạy một prompt mỗi run): prompt gốc + `buildCorrectionPrompt`. Planner tối đa 3 lần (1 + 2 lần xin lại).
- **Quy tắc §13 đã cụ thể hóa (Engine):** schema sai → 1 run sửa, lần 2 sai → subtask `failed`; timeout → thử lại 1 lần với implementer khác; crash → lưu thay đổi dở rồi thử lại 1 lần cùng agent; rate limit → chờ 30/60/120 s rồi đổi agent; chưa đăng nhập → task `paused`. Chỉ `command_not_found`/`spawn_failed` mới đánh dấu agent "không sẵn sàng" toàn cục; lỗi khởi động tạm thời đi đường crash/retry của riêng subtask.
- **Lưu thay đổi dở khi run crash** không dùng `git stash` (ngăn xếp stash dùng chung cho mọi worktree, sẽ lẫn vào `git stash list` của người dùng). Dùng commit riêng + ref `refs/orchestra/stash/<runId>`. Các ref này chưa bao giờ bị dọn (việc của Task 21).
- **Baseline kiểm tra repo chính:** lấy trước khi lập kế hoạch, kiểm tra sau mỗi run (kể cả Planner), lấy lại khi `plan.approved` và khi `paused→running`. Bỏ qua mục nhập dưới `.orchestra/` (config repo nằm ở đó). Vi phạm → task `failed` lý do `main_repo_modified`.
- **Review:** `maxReviewRounds` = số vòng sửa tối đa (review 1 lần + tối đa N chu kỳ sửa-rồi-review). Verdict hiệu lực: `approve` mà có issue `blocker`/`major` hoặc `acceptanceCheck.met === false` → `request_changes`. Việc áp review là một giao dịch (`TaskService.applyReview`). Engine (không phải ReviewEngine) khởi động run `fix` và merge. Dọn thay đổi của reviewer dùng `clean -ffd` (không `-x`, vì sẽ xóa artefact build bị ignore của implementer) rồi kiểm tra lại, lỗi thì thất bại đóng (fail closed).
- **Mô hình đe dọa P1 (chấp nhận):** agent dùng chung `.git` của worktree: file bị ignore, `info/exclude`, hook, `core.hooksPath`/config cục bộ và ref của nhánh khác không nằm trong phạm vi dọn dẹp hay `guardMainRepo`. Xem lại ở Task 19 và review cuối.
- **Xử lý xung đột merge:** core merge đầu nhánh tích hợp vào nhánh subtask (`--no-ff --no-commit`), implementer giải xung đột, `base_commit` đặt sau khi merge commit tạo xong. **Lệch spec** (spec §7/§13 ghi "rebase"); lý do: rebase viết lại lịch sử đã được review. Đã ghi `decisions.md`.
- **Trust của verify:** verify ở lớp config **repo** coi như lệnh agent: không chạy nếu chưa `orchestra trust` (băm cùng danh sách bị thực thi; không có TOCTOU). Chưa trust → task `awaiting_user_review` cờ `verifyBlocked: 'untrusted_verify'`. Lệnh bị `denyCommands` chặn → `verifyBlocked: 'denied_command'` (không `integrate_fix` vì agent không đổi được chính sách). Hết lượt sửa verify → `awaiting_user_review` cờ `verifyFailed`.
- **Task chỉ `running → integrating` khi mọi subtask `merged|skipped`.** Subtask `failed`/`blocked` giữ task ở `running` đến khi người dùng can thiệp (Task 21).
- Bộ lập lịch không có timer. Engine phải gọi `tick` khi `plan.approved`, subtask `merged/skipped/failed`, `run.ended`, `agent.health_changed`, đổi config, và khi người dùng thử lại subtask.

## 6. Việc phải xử lý theo task (carry-over)

**Task 19 (Permission + Budget)**
- Deny list đang so chuỗi thô: `sh -c "git push"`, `git -c k=v push`, `rm -fr`, `npm test && rm -rf ~` lọt qua → cần phân tích lệnh thật (tách toán tử shell, bóc `sh -c`/`cmd /c`, chuẩn hóa cờ). Đây là mục chặn nặng nhất còn lại của P1; cổng tối thiểu ở Task 18 chỉ là tạm thời.
- Thêm `HOME`/`USERPROFILE` vào danh sách env nhạy cảm; so khóa env không phân biệt hoa thường (Windows có thể có cả `PATH` lẫn `Path`).
- Ngân sách dùng `costUsd` **mới nhất** theo session (không cộng dồn; `used`/`size` của ACP là độ đầy ngữ cảnh, không phải token). Hỏi người dùng quá 120 s coi là từ chối.
- Xem lại mô hình đe dọa `.git` dùng chung (mục 5) và việc reviewer/implementer có thể ghi file bị ignore.
- Reviewer hiện coi lỗi giới hạn tốc độ/chưa đăng nhập là lỗi thường (rơi sang reviewer kế tiếp), không chờ/pause như luồng implement; cân nhắc.

**Task 20 (RpcServer + core.lock)**
- `migrate()` đọc `user_version` trước khi có khóa: hai tiến trình (`serve` + `run-once`) cùng mở DB có thể chạy migration hai lần → tuần tự hóa qua `core.lock` hoặc dùng `BEGIN IMMEDIATE`.
- Nối `EventPublisher` vào `createConfiguredRegistry` đã làm trong Engine; kiểm tra lại khi dựng `serve`.

**Task 21 (Recovery, điều khiển task, quyết định người dùng, dọn dẹp)** — nhiều việc bị dồn về đây, đọc kỹ:
- `task.pause`/`task.cancel` hiện **không** hủy các run đang chạy và **không** lan xuống subtask (Planner chờ `done` rồi mới nhận ra). Phải hủy run đang hoạt động (`runs.listByTask` + `RunManager.cancel`) và lan trạng thái xuống subtask; nhớ rằng subtask vẫn đổi trạng thái được khi task đã terminal/paused (chưa có chốt chặn).
- `SUBTASK_TRANSITIONS.failed = []`, nên `failed → ready` (thử lại subtask `failed`) **không thể xảy ra**; nhánh `from === 'failed'` trong hook thử lại của Engine hiện là mã chết. Cần chuyển đổi tương ứng hoặc đường riêng cho `subtask.retry`.
- **Bắt buộc:** thử lại/gán lại subtask `blocked` có worktree có thể bẩn (mọi reviewer đều không khôi phục được) **phải** đưa worktree về `head_commit` của subtask trước (`reset --hard` + `clean -ffd`, lưu vào `refs/orchestra/stash/<id>` nếu có gì), nếu không lần `commitAll` kế tiếp sẽ commit rác của reviewer.
- Recovery khi core khởi động lại: dọn worktree `<taskId>/plan` và nhánh `-plan` còn sót trước khi gọi lại `plan()`; một `plan()` mỗi task tại một thời điểm; task đang `integrating` (hoặc `running` giữa chừng `integrate_fix`) chưa được nhặt lại sau restart; baseline kiểm tra repo chính bị mất khi restart (chỉ lấy lại lười, đã ghi giới hạn); dọn `refs/orchestra/stash/*`.
- Chưa có hành động người dùng để **chạy lại tích hợp** từ `awaiting_user_review` (ví dụ sau `orchestra trust` hoặc sau khi thêm lệnh vào `allowCommands`).
- Luồng "đổi yêu cầu rồi kế hoạch lại" cần đường riêng: `savePlan` được nhận khi task đang `running` nhưng `approvePlan` chỉ chạy được ở `awaiting_plan_approval`.
- Subtask `blocked` vì `no_agent` không tự `ready` lại khi agent hồi phục (quyết định có chủ ý: chờ người dùng thử lại). Khi thử lại, Engine đã `expireHealth()` + `refreshHealth()`; nên giới hạn việc hết hạn cho các agent không khỏe (hiện hết hạn mọi agent).
- Hành động thử lại hiện quên danh sách agent đã bị loại trừ cho subtask đó.

**Task 22–23 (CLI, e2e)**
- Task 13 đã ghi front-matter vào `ORCHESTRA_TASK.md` (`kind`, `taskId`, `subtaskKey`, `round`): mock-agent ở Task 23 chọn kịch bản theo đó.
- Mock-agent có biến `ORCHESTRA_MOCK_STATE_FILE` để chỉ số prompt tăng qua nhiều tiến trình (mỗi run một tiến trình).

**Task 24 (Codex)**
- `@zed-industries/codex-acp` đã bị đánh dấu ngừng phát triển; cân nhắc chuyển sang `@agentclientprotocol/codex-acp` (ghim đúng phiên bản, kiểm tra lại binary win32).

**P2 và SEA (ngoài P1, vẫn còn)**
- ajv `compile()` dùng `new Function` → bị CSP của webview chặn; cần validator sinh sẵn hoặc entry chỉ chứa type.
- Adapter ACP trong SEA hiện chỉ dò theo PATH; phương án production ghi trong `decisions.md`, chưa làm. `scripts/build-sea.mjs` đã nhúng prompt qua `__ORCHESTRA_PROMPTS__` và migration qua `__ORCHESTRA_MIGRATIONS__`, nhưng **chưa chạy lại `pnpm build:sea`** sau Task 13–18; nên chạy một lần trước G1.

## 7. Nợ kỹ thuật đã ghi (để dành cho review cuối)

Danh sách đầy đủ là các dòng `minor (deferred)` và `parked` trong sổ; reviewer cuối phải triage chúng. Nhóm đáng xem sớm nhất:
- **Prompt integrity (Task 13/17):** văn bản người dùng/agent đưa thẳng vào `ORCHESTRA_TASK.md` không rào, không giới hạn độ dài (mô tả, `report.summary`, `issue.message`, mục nghiệm thu) → một khối ``` chưa đóng hoặc tiêu đề `## ` giả có thể phá/mạo danh cấu trúc file; `code()` thay dấu backtick bằng `'` làm đổi lệnh verify.
- Bộ trích kết quả: từ 16 dấu `}` thừa trở lên sau kết quả thì mất kết quả; chuỗi có hàng nghìn `{` không cân bằng làm mất kết quả.
- Run mà báo cáo sai schema hai lần để `runs.state = succeeded` trong khi subtask `failed` (spec ghi run `failed`); run không có thay đổi vẫn sang `in_review` với diff rỗng; `report.status` `blocked`/`partial` bị bỏ qua; `approve` với `acceptanceCheck` rỗng vẫn qua cổng chất lượng (đúng chữ spec — cân nhắc yêu cầu mỗi tiêu chí một kiểm tra).
- `runReview` lấy HEAD kỳ vọng từ worktree hiện tại thay vì ghim vào `subtask.headCommit`.
- `failStranded` không xét trạng thái task (pause đồng thời khiến subtask bị `failed`); `engine.ts` ~670 dòng (nên tách xử lý sau-run: reassign, agent không sẵn sàng, tạm dừng vì đăng nhập, subtask kẹt).
- Chờ slot bận bằng polling 250 ms (registry không có cơ chế đánh thức) có thể làm subtask `ready` mới lấn slot.
- Test: nhiều test viết sau mã, không có log RED; test "50 chuyển trạng thái song song" không thể fail nếu thiếu mutex (thân đồng bộ).
- Nợ P0 cũ trong `docs/handover.md` mục 10 và `docs/review-log-p0.md`.
- Prettier báo ~8 file cũ chưa đụng tới (`config/*`, `core/src/index.ts`, `cli/trust.test.ts`): đừng reformat chung với commit tính năng.

## 8. Môi trường và lệnh

Như `docs/handover.md` mục 4 và 9 (Windows 11, Git Bash, Node 25.9.0, pnpm 11.18.0, git 2.55, TypeScript 6.0.3; Node chạy thẳng `.ts`; chỉ cú pháp xóa được; import tương đối có đuôi `.ts`; worktree tối đa 215 ký tự đường dẫn; `ORCHESTRA_HOME` ngắn khi thử agent thật; test luôn dùng thư mục tạm, không bao giờ gọi agent thật). Bổ sung:

```bash
pnpm typecheck && pnpm lint && pnpm test      # cổng chất lượng mỗi task (hiện: typecheck lỗi do WIP Task 18)
git status --short                             # cây đang bẩn: integrator.ts, command-match.ts, permission-broker.ts
tail -60 .superpowers/sdd/plan/progress.md     # sổ: trạng thái thật của quy trình
```

CI (`.github/workflows/ci.yml`) vẫn chưa chạy lần nào vì chưa có remote; các test POSIX (dọn tiến trình mồ côi, bit exec, kill nhóm tiến trình của verify) mới chỉ được viết và chưa từng chạy trên POSIX.

## 9. Khi nào phải dừng lại hỏi người dùng

Như `docs/handover.md` mục 8: đạt G1 (báo bằng chứng: lệnh, output chính, commit); cần chạy agent thật tốn đáng kể; cần cài phần mềm hệ thống; hoặc một lựa chọn nền tảng của đặc tả tỏ ra không khả thi. Thêm: không push, không tạo remote nếu chưa được yêu cầu; không commit hộ cây đang bẩn của người dùng khi chưa rõ.

Người dùng đã yêu cầu **dừng sau Task 18 để bàn giao**, nên Task 19 trở đi chưa được lệnh bắt đầu. Hỏi lại người dùng nếu chưa có lệnh rõ ràng.
