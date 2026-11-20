# Bàn giao: thực thi kế hoạch P4 → G4 (Subagent-driven)

Viết ngày 2026-11-20. Đây là **điểm bắt đầu cho phiên thực thi P4**. Bối cảnh sau P3 nằm ở `docs/handover-p3.md`.

## 1. Đọc gì, theo thứ tự

1. **File này.**
2. **Spec, đã được người dùng duyệt ngày 2026-11-20:** `docs/superpowers/specs/2026-11-20-p4-design.md`. Đây là nguồn quyết định cao nhất khi kế hoạch mơ hồ hoặc mâu thuẫn.
3. **Kế hoạch:** `docs/superpowers/plans/2026-11-20-p4-g4.md` (16 task, P4.1–P4.16). Đọc kỹ Global Constraints và Review Focus: mỗi dòng Review Focus đã có test ở task sở hữu nó.
4. **Bối cảnh:** `docs/handover-p3.md` (§4 bài học G3, IntelliJ sandbox, Playwright với JCEF). Đọc thêm `docs/conventions.md` và `docs/decisions.md` khi cần.

## 2. Trạng thái lúc bàn giao

- **Nhánh:** `feat/p4-g4`, tách từ `origin/main` ở `4315334` (PR #5 của P3 đã squash-merge). Nhánh **không có upstream và chưa push**. Working tree sạch.
- **Commit trên nhánh:** `5af3d7e` (spec), `1f7bfcc` (kế hoạch, kèm một cập nhật nhỏ cho spec §5.3).
- **Kiểm chứng gần nhất:** xem §8, ghi lúc bàn giao.
- **G3:** người dùng đã xác nhận ngày 2026-11-19.
- **Kế hoạch P4:** chưa làm task nào.
- Nhánh cũ `feat/p3-g3` đã merge. Đừng làm tiếp trên nó.

## 3. Cách thực thi: Subagent-driven (người dùng đã chọn)

- Dùng skill `superpowers:subagent-driven-development` với file kế hoạch ở trên.
- Mỗi task giao cho một subagent implement mới, rồi một reviewer mới kiểm trước khi sang task sau. Hết các task thì review cả nhánh bằng model mạnh nhất (P4.15, bước 2).
- **Workspace và ledger** đặt ở `.superpowers/sdd/2026-11-20-p4-g4/`. Thư mục `.superpowers/` đã có trong `.gitignore`. Nếu ledger đã có dòng `Task N: complete` thì **không làm lại task đó**. Tin ledger và `git log` hơn trí nhớ.
- **Model và mức review:**
  - **Model mạnh, reviewer kỹ:** P4.2 (máy trạng thái: đường ra của `failed`, hồi sinh subtask, khoá mutex), P4.4 (engine phản ứng với `failed → …`, chụp lại mốc repo chính, kiểm nhánh và ngân sách) và P4.11 (màn chi tiết, task UI lớn nhất). Một lỗi ở P4.2/P4.4 có thể làm task chạy lại phần đã merge, hoặc che việc agent ghi ra ngoài worktree.
  - P4.6 và P4.7 đụng vào agy. Reviewer phải kiểm rằng không test nào khởi chạy agy thật.
  - Các task còn lại dùng model thường.
- **Thứ tự:** làm đúng thứ tự P4.1 → P4.16. P4.9 cần P4.1, P4.4 và P4.5. P4.10–P4.13 cần P4.9. P4.12 dùng một ô chọn planner tạm, P4.13 thay nó bằng `AgentModelPicker`.
- **Commit:** mỗi task một hoặc vài commit, theo Conventional Commits, scope là mã task (ví dụ `feat(P4.2): …`). Kết thúc message bằng:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  ```

- **Cổng của mỗi task:** `pnpm run typecheck && pnpm run lint && pnpm test` xanh. Chạy `pnpm test` ở chế độ nền: trên Windows nó chạy vài phút, và người dùng từng dừng một lệnh dài chạy ở chế độ thường.

## 4. Các điểm dừng bắt buộc (phải hỏi người dùng)

| Khi nào | Hỏi gì |
|---|---|
| P4.14 bước 5 | Báo trước khi chạy driver mock. Driver mở VS Code thật, `run-g3.mjs --mock` mở IntelliJ sandbox thật, và người dùng nhìn màn hình. Không tốn hạn mức agent, nên chỉ cần báo, không cần chờ cho phép |
| P4.16 bước 1 | Cho phép chạy G4 thật: Claude + 9router trên `e2e/fixtures/sample-repo`, dùng `~/.orchestra` thật, khoảng 15–20 phút |
| P4.16 bước 2 | Người dùng xác nhận G4. **Không tự tuyên bố G4 đạt** |
| P4.16 bước 3 | Cho phép push `feat/p4-g4` và mở PR. Repo `kuon-bui/orchestra-ext` là **public** |
| Khi cần | Mọi lần chạy agent thật khác, mọi lần dùng Codex, mọi lần khởi chạy agy thật (kể cả probe "chỉ `initialize`" ở spec §5.4.3), mọi lần sửa `~/.orchestra/config.json` |

Ngoài các điểm trên, làm liền một mạch, không cần hỏi giữa các task. Gặp mâu thuẫn thì quyết theo spec và ghi `Ruling:` vào ledger.

## 5. Các quyết định đã chốt (đừng hỏi lại)

- **Bản 1.0 dành cho chính người dùng.** Không làm JetBrains Marketplace, ký plugin, notarize macOS, kiểm tra khói hằng đêm hay rà soát điều khoản. Để sau 1.0: `HeadlessAdapter`/FR-13, FR-14, thống kê theo agent, xuất Markdown, trợ lý chat phạm vi người dùng, gói chẩn đoán, kiểm tay DataGrip.
- **Xem tiến độ:** thẻ board có thanh bước và việc cuối cùng của từng subtask; bấm thẻ thì mở màn chi tiết; màn Hoạt động bị bỏ.
- **Chạy tiếp task `failed` (cách A):** ghi `failedFrom`, RPC `task.continue` đưa task về đúng trạng thái đó. Cùng task, cùng nhánh, không duyệt lại kế hoạch. Không sao task, không làm lại từ đầu.
- **Hồi sinh subtask chỉ xảy ra lúc Chạy tiếp,** không đổi đường hỏng hiện có (spec §5.3, cập nhật 2026-11-20). Nhờ vậy G1–G3 giữ nguyên hành vi.
- **`main_repo_modified` phải được người dùng xác nhận** sau khi thấy danh sách file đã đổi.
- **Dữ liệu:** core thêm `progress` vào `task.list`/`task.get`; màn chi tiết tải sự kiện của riêng task qua `task.events`. Không phát lại cả repo.
- **agy:** run chỉ đọc dùng mode `default`; probe tự động chỉ khi agy được cần; thông báo dịch vụ thì coi như agy không sẵn sàng.
- **G4 (định nghĩa mới):** CI xanh trên 3 hệ điều hành, cộng một lần chạy thật trong VS Code. Trong lần chạy đó task bị làm hỏng bằng `main_repo_modified`, rồi được Chạy tiếp tới `awaiting_user_review`. Chấm bằng `scripts/g4/evidence.mjs`, 7 mục.
- **Agent thật:** Claude + 9router, không Codex.

## 6. Quy tắc không được phá

- **Không test nào được khởi chạy agy thật.** Core thật trong test phải trỏ `agents.agy.command` vào đường dẫn không tồn tại. Mock home của G2/G3 đã khai agy là chưa cài; G4 mock home cũng phải vậy.
- **Đếm file hội thoại của agy** trong `~/.gemini/antigravity-cli/conversations` trước và sau mỗi lần chạy `pnpm test` và các driver mock. Mốc: **28**. Số này đổi tức là có test đã chạm agy thật: dừng lại và tìm nguyên nhân.
- **Tắt tiến trình:** chỉ giết tiến trình của chính phiên (java của sandbox IntelliJ có `orchestra-intellij` + `jbr` trong dòng lệnh, và core có đường dẫn sample repo trong dòng lệnh). Đừng giết mọi `orchestra-core.exe`, vì có thể trúng core VS Code của người dùng.
- **Không sửa dữ liệu thật** trong `~/.orchestra/repos/*`. Có 9 repo thử nghiệm đang có task kẹt ở `running`; đó là dữ liệu cũ, không phải việc của P4.

## 7. Thông tin môi trường và bẫy đã gặp

- **Máy:** Windows 11, Git Bash, Node 25.9.0, pnpm 11.18.0. Bash chạy trong sandbox; Gradle và curl cần tắt sandbox mới tải được, và nên dừng Gradle daemon trước.
- **Test e2e** không được import tĩnh file trong `packages/core/src` (lỗi `tsc -b` TS6307). Import qua `new URL('../../packages/core/src/…', import.meta.url).href`.
- **Kịch bản mock** sinh từ `e2e/fixtures/write-scenarios.mjs` (P4.4 thêm kịch bản `continue`). Sửa script rồi sinh lại, đừng sửa JSON bằng tay.
- **Ghi file:** Python ở chế độ text trên Windows ghi CRLF, nên dùng `newline=''`. Trong heredoc của Bash, `\n` thành xuống dòng thật trong chuỗi TS; chuỗi có `\n` thì dùng tool Edit.
- **Driver:**
  - G2: `node scripts/g2/run-g2.mjs --ide vscode --mock --dev`, PASS 8/8.
  - G3: `node scripts/g3/run-g3.mjs --mock`, PASS 8/8. Cần build trước: `build:web`, `build:sea`, `build:vscode`.
  - Cảnh báo "No models recorded" là bình thường với mock.
  - Bẫy của IntelliJ sandbox xem `docs/handover-p3.md` §4.
- **Claude Code CLI không có trong PATH.** File chạy nằm ở `~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe`.
- **9router-acp:** `C:\Users\kuon\code\9router-acp`. Lệnh `node dist/cli.js --check` phải thoát `0`. Chỉ đọc kết quả lệnh, không đọc config hay key.
- **`gh`** đăng nhập với tài khoản `kuon-bui`.
- **Code liên quan, đã kiểm khi viết kế hoạch:**
  - worktree của subtask và của tích hợp tự dựng lại từ nhánh (`implement-flow.ts` `ensureWorktree`, `integrator.ts` `worktreeOf`);
  - snapshot repo chính lấy lười qua `Engine.snapshotOf` và bị xoá khi task kết thúc;
  - `EventStore.since(seq, taskId, limit)` đã có;
  - `events` chỉ có chỉ mục `(task_id, seq)`;
  - test e2e "8 core restart mid-task" đã phủ việc giết core rồi mở lại.

## 8. Kiểm chứng lúc bàn giao

Chạy ngày 2026-11-20 trên `feat/p4-g4` (`1f7bfcc`; nhánh chỉ thêm tài liệu so với `main` ở `4315334`):

- `pnpm run typecheck && pnpm run lint && pnpm test` thoát `0`: 117 file test, **1831 pass, 3 skipped**, khoảng 292 s.
- File hội thoại của agy: 28 trước và 28 sau.
- Chưa chạy `./gradlew test` và các driver mock trên nhánh này. P4 không đụng Kotlin; P4.15 chạy lại tất cả.

## 9. Khi xong

- Báo bằng chứng G4 (bảng `evidence.json`, ảnh chụp, hash, task ID, link CI) rồi **chờ người dùng xác nhận G4**.
- P4.15 viết `docs/handover-p4.md` và cập nhật `docs/roadmap.md`, `docs/spec.md`, `docs/decisions.md`.
- Xoá workspace `.superpowers/sdd/2026-11-20-p4-g4/` sau khi đã review xong cả nhánh.
