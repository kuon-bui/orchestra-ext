# Bàn giao P4: xem tiến độ, chạy tiếp task hỏng, cổng G4

Tài liệu này nối tiếp `docs/handover-p3.md`. Nó ghi trạng thái sau khi viết xong code P4 (nhánh `feat/p4-g4`, tách từ `main` ở `4315334`), cách kiểm lại, và việc còn lại (chạy G4 thật và push). Đọc xong file này là đủ để một agent mới tiếp tục, không cần hỏi lại.

- Thiết kế (thắng kế hoạch khi mâu thuẫn): `docs/superpowers/specs/2026-11-20-p4-design.md`.
- Kế hoạch theo task: `docs/superpowers/plans/2026-11-20-p4-g4.md`.
- Mọi quyết định nhỏ và điểm lệch so với kế hoạch: các mục `(P4.x, …)` ở cuối `docs/decisions.md`.
- Hai bàn giao giữa chừng khi thực thi kế hoạch (quy tắc, bẫy môi trường): `docs/handover-p4-exec.md`, `docs/handover-p4-exec-2.md`.

---

## 1. Trạng thái

- **Bản 1.0 dành cho chính người dùng** (người dùng nói ngày 2026-11-20), không nhắm phát hành rộng.
- **Code P4.1 → P4.14 xong và đã qua review từng task.** P4.15 (tài liệu) xong ở commit `docs(P4.15)`. Review toàn nhánh và cổng cuối (full test, gradle, driver mock G4/G2/G3) do controller chạy sau commit đó.
- **G4 chưa đạt và chưa được người dùng xác nhận.** Chưa có lần chạy thật nào. Không ai được tự tuyên bố G4 đạt.
- **Chưa push.** Nhánh `feat/p4-g4` không có upstream. Repo `kuon-bui/orchestra-ext` là công khai, nên phải hỏi người dùng trước khi push và mở PR.
- IntelliJ (Kotlin) không đổi trong P4: mọi thứ mới nằm ở protocol, core, web-ui, MCP và tài liệu.

### Commit

| Task | Commit | Nội dung |
|---|---|---|
| Tài liệu | `5af3d7e`, `1f7bfcc`, `c3bc110`, `cb95a97` | Thiết kế, kế hoạch, hai bàn giao thực thi |
| P4.1 | `406ca2b` | Giao thức: `TaskProgress`, `failedFrom`/`failedReason`, `task.events`, `task.continue` |
| P4.2 | `846a7f0` | `tasks.failed_from` (migration 010), `TaskService.continueTask` |
| P4.3 | `920ce43` | Danh sách file đổi khi `main_repo_modified` |
| P4.4 | `b8125ab`, `2bcd56e` | `Engine.continueTask` và RPC `task.continue` |
| P4.5 | `facf9e9`, `0f837db` | `task.events` và `progress` trong `task.list`/`task.get` (migration 011, chỉ mục sự kiện theo run) |
| P4.6 | `fbb8c1e` | agy: thông báo dịch vụ coi như agent không dùng được |
| P4.7 | `83c3ce4` | agy: run chỉ đọc dùng `default`; chỉ thăm dò health khi agy được cần |
| P4.8 | `b16108b` | MCP `orchestra_control` có `continue` |
| P4.9 | `dcf3999` | Store web-ui: progress, màn task, continue |
| P4.10 | `7d24f2e`, `7892fb6` | Thẻ board: thanh bước, việc cuối cùng, nút Chạy tiếp |
| P4.11 | `fcdaf19`, `73d5822` | Màn chi tiết task, bỏ màn Hoạt động |
| P4.12 | `f3a7330` | Hộp thoại Chạy tiếp |
| P4.13 | `87297d0`, `d8156bb` | Bộ chọn agent và model (tạo task, Advanced, forecast, màn Agent) |
| P4.14 | `34c0490` | Checklist G4, `scripts/g4/evidence.mjs`, driver `scripts/g4/run-g4.mjs --mock` |
| Sửa UI | `10a85a7` | Thanh bên hẹp (~340 px) không tràn; race bấm thẻ |
| P4.15 | `a3a5f2e`, `4fc32c9`, `4d0705f` | Sửa test `k1`; tài liệu và file này |
| Sửa sau review toàn nhánh | `5d471ac`, `1f59282`, `docs(P4.15)` cuối | `task.events` dùng chỉ mục theo task, `progress` bỏ qua payload hỏng, MCP nói bước tiếp theo, test engine cho từng dòng bảng sửa; hộp thoại Chạy tiếp (tên task, kết quả muộn, "Giữ model hiện tại"), mọi lần chuyển màn đi qua bộ đếm điều hướng; tài liệu |

Dùng `git log origin/main..HEAD` làm nguồn đúng (`main` ở máy này đã cũ, xem §4).

---

## 2. Đã làm (tóm tắt)

- **Xem tiến độ.**
  - Core tính `progress` (bước hiện tại, run và việc cuối cùng của từng subtask, run cấp task) trong `task.list`/`task.get`; hàm `stepOf` và `lastActivityOf` nằm ở `packages/protocol/src/progress.ts`, dùng chung cho core và web-ui (web-ui import qua subpath `@orchestra/protocol/progress`, vì barrel kéo Ajv mà CSP của webview chặn Ajv).
  - RPC `task.events {taskId, afterSeq?, limit?}` trả sự kiện của riêng task, có phân trang. Màn chi tiết và board không bao giờ phát lại cả lịch sử repo (`events.subscribe {sinceSeq: 0}`).
  - Thẻ board có thanh bước năm ô và dòng việc cuối cùng; bấm thẻ mở màn chi tiết (`TaskDetailScreen`), thay màn Hoạt động.
- **Chạy tiếp task `failed`.**
  - `failed` vẫn là trạng thái cuối với recovery, lịch dọn dữ liệu và CLI `run`; chỉ `task.continue` đưa task ra, và chỉ về đúng `failedFrom`.
  - Core sửa theo lý do hỏng (bảng ở spec §5.3 và `docs/spec.md` §7): dựng lại worktree từ nhánh, đưa subtask bị kéo theo về `ready`, chụp lại mốc repo chính, lập kế hoạch lại nếu hỏng lúc planning. Không làm lại từ đầu, không tạo task mới, không đổi tên nhánh, không duyệt lại kế hoạch.
  - `main_repo_modified` cần `confirmMainRepo: true`, sau khi UI hiện lý do và danh sách file đã đổi. Chạm trần ngân sách thì cần `budget` mới. Thiếu nhánh thì từ chối (`missing_branches`).
  - UI: nút Chạy tiếp trên thẻ và màn chi tiết; hộp thoại chỉ mở khi cần quyết định (planner, xác nhận repo chính, nâng ngân sách). MCP: `orchestra_control` với `action: continue`.
- **Chọn agent và model.** Ô chọn planner và phần Advanced (gập sẵn, ghim model theo loại run) khi tạo task; `plan.forecast` ở bước duyệt kế hoạch; model, tier và cooldown ở màn Agent; `run.model_changed` trong log.
- **Sửa agy.** Thông báo dịch vụ thành lỗi `unavailable` (agy bị đánh dấu không sẵn sàng, subtask chuyển sang agent khác); run chỉ đọc dùng mode `default`; health của agy chỉ tự động kiểm khi agy được cần, ngoài ra là `unknown`.
- **Vận hành (chỉ kiểm, không đổi code):** `recover()` chạy tiếp task kẹt `running` khi repo mở; `purgeOldTasks` theo `retentionDays`; log xoay vòng đã có. Chi tiết ở decisions P4.15.
- **Tương thích:** thay đổi giao thức đều là bổ sung, `PROTOCOL_VERSION` vẫn là 1. Web-ui mới gặp core cũ: không có nút Chạy tiếp (không có `failedFrom`), board hiện thẻ theo trạng thái, màn chi tiết dùng `task.get` (mỗi run chỉ có câu trả lời cuối). Core cũ trả lỗi `-32601` cho method không có trong `RPC_METHODS` của nó, và trả `null` cho method nó liệt kê mà chưa có handler; web-ui coi cả hai là "core cũ".
- **Tài liệu:** `docs/roadmap.md` (P4), `docs/spec.md` (FR-10, mục 7, 9, 10, 11, agy, ví dụ cấu hình), `docs/usage-vscode.md` §2.5–2.7, `docs/usage-intellij.md`, `docs/usage-mcp.md`, `docs/decisions.md`.

---

## 3. Kiểm lại

```
pnpm install
pnpm run typecheck && pnpm run lint && pnpm test
cd intellij && ./gradlew test && cd ..
pnpm run build:web && pnpm run build:sea && pnpm run build:vscode
node scripts/g4/run-g4.mjs --mock                       # G4 mock PASS 7/7
node scripts/g2/run-g2.mjs --ide vscode --mock --dev    # G2 PASS 8/8
node scripts/g3/run-g3.mjs --mock                       # G3 PASS 8/8
```

- `pnpm run typecheck && pnpm run lint && pnpm test` ngày 2026-11-21 (sau đợt sửa review toàn nhánh): thoát 0, 124 file test, **1998 pass, 3 skip**, khoảng 372 s. Trên Windows nó chạy vài phút, nên chạy ở chế độ nền. Gradle và các driver mock chạy lại sau đợt review toàn nhánh (controller).
- **Đếm file hội thoại của agy** trong `~/.gemini/antigravity-cli/conversations` trước và sau `pnpm test` và sau các driver mock: **phải giữ 28**. Đổi tức là có test đã chạm agy thật; dừng lại và tìm nguyên nhân. Core thật trong test phải trỏ `agents.agy.command` vào đường dẫn không tồn tại; mock home của G2/G3/G4 khai agy là chưa cài.
- Không test nào trong `pnpm test` hay `./gradlew test` được gọi agent thật, mở IDE thật hay dùng mạng. Các driver mock mở VS Code thật (G4, G2) và IntelliJ sandbox thật (G3), và người dùng nhìn màn hình, nên báo trước khi chạy. Chúng không tốn hạn mức agent.
- Driver G4 mock (`scripts/g4/run-g4.mjs`): mở VS Code trên repo mẫu mới, tạo task hai subtask (kịch bản `e2e/fixtures/scenarios/g4`, sinh từ `e2e/fixtures/write-scenarios.mjs`; đừng sửa JSON bằng tay), sửa README.md ở repo chính để task hỏng `main_repo_modified`, hoàn tác, bấm Chạy tiếp và xác nhận, `keep_branch`, tải lại cửa sổ rồi kiểm board và màn chi tiết. Kết quả ở `dist/g4-results/mock-<ts>/` (`run.json`, ảnh, `evidence.json`, `evidence.txt`). Chỉ `--mock` là tự động.
- Chấm bằng chứng từ DB: `node scripts/g4/evidence.mjs <repo> [--task <id>] [--out evidence.json]`. Thoát 0 chỉ khi đủ 7 mục: `failed_by_main_repo`, `continued`, `merged_not_lost`, `no_replan`, `reached_review`, `branch_kept`, `activity_logged`. Logic nằm ở `e2e/helpers/g4-checklist.ts` (có test).
- Ảnh chụp của các driver mock là chỗ duy nhất kiểm được bố cục thanh bên hẹp thật (thẻ board và màn duyệt kế hoạch không tràn hay bị cắt): xem lại ảnh sau mỗi thay đổi UI.

---

## 4. Việc còn lại: P4.16 (phải hỏi người dùng)

1. **Hỏi người dùng trước khi chạy G4 thật** (Claude + 9router, không Codex, `~/.orchestra` thật, khoảng 15–20 phút, tốn hạn mức). Không có driver tự động cho chế độ thật; làm tay theo checklist ở `docs/roadmap.md` (G4) và spec §5.7, trên bản sao repo mẫu `e2e/fixtures/sample-repo` (như G1–G3, hàm `prepareSampleRepo` trong `scripts/g1/task.mjs`). Cấu hình repo mẫu để review của S1 chạy trong lúc S2 còn implement (`maxParallelRuns: 3`, xem `ORCHESTRATION` trong `scripts/g4/run-g4.mjs`). Dùng một repo mẫu riêng; đừng chạm các repo thử nghiệm đang có sẵn trong `~/.orchestra/repos/`.
   - **Đã chạy 2026-11-24** (người dùng đồng ý): `node scripts/g4/run-g4.mjs --real` (driver có thêm chế độ thật, commit `e3b2d4d`, `441e989`), trên code `feat/p5`. Task `01M85NTVZYWSN5RSRY8E11GBTX`, **G4 PASS 7/7**, kết quả và ảnh ở `dist/g4-results/real-1795486991242/`. Lần chạy đầu (`real-1795486509608`) cũng đạt 7/7 về DB nhưng driver dừng vì bấm giữa thẻ trúng dòng subtask (đã sửa). **Chờ người dùng xác nhận G4.**
2. Trong lúc chạy: tạo task hai subtask; theo dõi thanh bước và dòng việc cuối trên board; mở màn chi tiết; trong lúc implement sửa một file tracked ở repo chính để task hỏng `main_repo_modified`; hoàn tác thay đổi; bấm Chạy tiếp và xác nhận; chờ `awaiting_user_review`, verify xanh, `keep_branch`; đóng và mở lại VS Code, kiểm board và màn chi tiết. Chụp ảnh từng bước.
3. Chấm bằng `scripts/g4/evidence.mjs`, lưu kết quả và ảnh dưới `dist/g4-results/real-<ts>/` (thư mục `dist/` không commit). Báo bằng chứng cho người dùng (bảng `evidence.json`, ảnh, task ID, hash commit) rồi **chờ người dùng xác nhận G4**.
4. **Hỏi người dùng trước khi push** `feat/p4-g4` và mở PR (repo công khai). PR nhắm `origin/main` (`4315334`, commit P3 đã merge); nhánh `main` ở máy này đã cũ, đừng so hay rebase lên nó. Sau khi mở PR, kiểm CI xanh trên cả ba hệ điều hành và các job IntelliJ: đó là mục 1 của G4. Các job CI mới của P3 (`intellij`) cũng chưa từng chạy; lần chạy đầu là ở PR này (xem `docs/handover-p3.md`).
5. Sau khi review xong cả nhánh, xoá workspace `.superpowers/sdd/2026-11-20-p4-g4/` (git bỏ qua thư mục này).

Agent thật trong lần chạy này dùng Claude Code cài ở `~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe` (không có trong `PATH`) và 9router ở `C:\Users\kuon\code\9router-acp` (`node dist/cli.js --check` phải thoát `0`). Chỉ đọc kết quả lệnh, không đọc config hay key.

---

## 5. Test hay hỏng ngẫu nhiên trên Windows (không do P4)

Bốn test e2e dưới đây giờ hỏng ngẫu nhiên trên Windows (ba vì EPERM khi dọn thư mục tạm, một vì thời gian). Chạy riêng test đó để xác nhận trước khi coi là lỗi, và để ý các shard Windows của CI ở PR:

- `e2e/core` "budget exceeded → paused → resume": EPERM khi `rmSync` dọn thư mục tạm.
- `e2e/core` "core restart mid-task": poll trong 5 s, nhạy với tải máy.
- `e2e` test 10 "G1 CLI lifecycle": EPERM trên `.git/config`.
- `e2e` models "4 pinned model unavailable": EPERM.
- (Đã sửa ở P4.15, `a3a5f2e`) `workspace-manager.test.ts` hỏng chắc chắn khi tên thư mục tạm ngẫu nhiên chứa "k1".

---

## 6. Hoãn lại và góp ý nhỏ chưa sửa

**Để sau 1.0** (người dùng đồng ý 2026-11-20): `HeadlessAdapter` (`agy -p`) và FR-13; FR-14; thống kê theo agent; xuất báo cáo Markdown; kết nối trợ lý chat ở phạm vi người dùng và tự phát hiện trợ lý đã cài; lệnh "Xuất gói chẩn đoán"; kiểm tay trên DataGrip 2026.2. **Bỏ hẳn:** JetBrains Marketplace và ký plugin, notarize macOS, kiểm tra khói hằng đêm, rà soát điều khoản sử dụng của từng CLI.

**Mở:** probe agy chỉ `initialize` (spec §5.4.3) cần agy thật để chứng minh nó không tạo hội thoại; chưa làm và phải hỏi trước khi chạy agy thật. Thông báo native khi task `failed` chưa có nút Chạy tiếp (spec ghi là tuỳ chọn).

**Góp ý nhỏ từ review từng task (chưa sửa, theo mức đáng chú ý):**

- Core: suy `failedFrom` cho task `failed` cũ gây truy vấn N+1 khi liệt kê nhiều task; scheduler chạy các vòng kiểm health thừa khi agy không được cần (`needsProbe()`); chưa có cách bổ sung trong giao thức để xoá một pin (hộp thoại Chạy tiếp chỉ ghi "Giữ model hiện tại" thay vì cho xoá); chưa có cờ `hello.capabilities`; `in_review → ready` lúc Chạy tiếp chưa cho người dùng chọn.
- web-ui: mỗi sự kiện dựng lại cả timeline và render lại mọi dòng (nên `React.memo` cho `ActivityLog`/`RunBlock`); `continueOptions` có thể dựng `{maxUsd: NaN}` nếu gọi không qua guard của UI; `hasPinnableModels` bỏ qua `roles` (agent chỉ có vai trò planner vẫn làm hiện Advanced với ô trống).
- Test: `reached_review` của checklist G4 không neo `integration.result` cuối sau lần Chạy tiếp; thiếu vài ca âm (đếm bù, lý do hỏng khác, mặc định của `evidence.mjs`); test `g4-evidence` chậm thêm ~37 s.
- Driver: `--dev` của `run-g4.mjs` là cờ không làm gì (chỉ nói rõ ý).

---

## 7. Môi trường và bẫy

- Windows 11, Git Bash và PowerShell, Node 25.9, pnpm 11. Build SEA cần Node có `--build-sea`. Gradle và curl có thể cần tắt sandbox mới tải được; dừng Gradle daemon trước.
- Test e2e không được import tĩnh file trong `packages/core/src` (lỗi `tsc -b` TS6307); import qua `new URL('../../packages/core/src/…', import.meta.url).href` hoặc `@orchestra/core`.
- Python ở chế độ text trên Windows ghi CRLF; `docs/roadmap.md`, `docs/usage-intellij.md`, `docs/usage-mcp.md` và vài handover cũ đang là CRLF, các file docs khác là LF. Giữ đúng kiểu xuống dòng của từng file khi sửa.
- Tắt tiến trình: chỉ giết tiến trình của chính phiên (java của sandbox IntelliJ có `orchestra-intellij` + `jbr` trong dòng lệnh; core có đường dẫn repo mẫu trong dòng lệnh). Đừng giết mọi `orchestra-core.exe`, vì có thể trúng core VS Code của người dùng.
- Thanh bên hẹp (~340 px): con của grid/flex phải có `min-w-0`; chữ có thể chứa đường dẫn dài dùng `[overflow-wrap:anywhere]`, không dùng `break-words`; bảng rộng dùng `overflow-x-auto`.
- Không sửa `~/.orchestra/config.json` và không đụng `~/.orchestra/repos/*` (có 9 repo thử nghiệm với task kẹt `running`: dữ liệu cũ, không phải việc của P4).
- Commit theo Conventional Commits, scope là mã task, kết thúc bằng dòng `Co-Authored-By` ghi đúng model đã viết commit.
