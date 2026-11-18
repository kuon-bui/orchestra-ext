# Bàn giao: thực thi kế hoạch P2 → G2 (Subagent-driven)

Viết ngày 2026-11-17. Đây là **điểm bắt đầu cho phiên thực thi P2**. Bối cảnh chung của P2 nằm trong `docs/handover-p2r.md`.

## 1. Đọc gì, theo thứ tự

1. **File này.**
2. **Spec, đã được người dùng duyệt:** `docs/superpowers/specs/2026-11-17-p2-g2-design.md`. Đây là nguồn quyết định cao nhất khi kế hoạch mơ hồ hoặc mâu thuẫn.
3. **Kế hoạch:** `docs/superpowers/plans/2026-11-17-p2-g2.md`. Đọc kỹ phần Global Constraints và Review Focus.
4. **Bối cảnh:** `docs/handover-p2r.md` (§5 bài học từ G1, §6 quy tắc). Đọc thêm `docs/conventions.md`, `docs/decisions.md` khi cần.

## 2. Trạng thái lúc bàn giao

- **Nhánh:** `main`, chưa push, chưa có remote. Working tree sạch. HEAD là commit `docs(P2): implementation plan for P2 to G2` (`abf81fc`).
- **Kiểm chứng gần nhất (2026-11-17):** `pnpm typecheck && pnpm lint && pnpm test` thoát `0`: 90 file test, 1382 pass, 3 skipped.
- **G1:** người dùng đã xác nhận đạt ngày 2026-11-17.
- **Kế hoạch P2:** chưa làm task nào.

## 3. Cách thực thi: Subagent-driven (người dùng đã chọn)

- Dùng skill `superpowers:subagent-driven-development` với file kế hoạch ở trên.
- Mỗi task giao cho một subagent implement mới, rồi một reviewer mới kiểm trước khi sang task sau. Hết các task thì review cả nhánh bằng model mạnh nhất.
- **Workspace và ledger** nằm ở `.superpowers/sdd/2026-11-17-p2-g2/` (đã có trong git ignore). Nếu ledger đã có dòng `Task N: complete` thì **không làm lại task đó**; tin ledger và `git log` hơn trí nhớ.
- **Model:**
  - Subagent implement các task core, extension và UI (Task 2, 3, 4, 5): dùng model mạnh.
  - Task 2 sửa migration và RPC server, và Task 3 khởi chạy tiến trình. Hai task này cần reviewer kỹ.
- Mỗi task một commit (hoặc vài commit). Tin nhắn commit theo Conventional Commits, scope là mã task, ví dụ `feat(P2.6): …`, kết thúc bằng:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  ```

  Quy ước này có hiệu lực từ Task 1, vì chính Task 1 sửa `conventions.md`.

## 4. Các điểm dừng bắt buộc (phải hỏi người dùng)

| Khi nào | Hỏi gì |
|---|---|
| Task 9 | Cho phép chạy G2 thật. Mỗi IDE (VS Code, Antigravity) khoảng 15 phút, tốn hạn mức của Claude và 9router |
| Task 11, bước 3 | Cho phép `git remote add origin git@github.com:kuon-bui/orchestra-ext.git` và `git push`. Repo là **public**, push đồng nghĩa với công khai toàn bộ lịch sử |
| Publish lần đầu | Người dùng tự làm: đặt `publisher` thật trong `packages/vscode/package.json`, cấu hình OIDC trusted publishing cho Marketplace và đặt biến repo `VSCE_OIDC=true`, tạo secret `OVSX_PAT`, rồi merge PR của Release Please |
| Khi cần | Mọi lần chạy agent thật khác, mọi lần dùng Codex, mọi lần sửa `~/.orchestra/config.json` |

Ngoài các điểm trên, làm liền một mạch, không cần hỏi giữa các task. Gặp mâu thuẫn thì quyết theo spec và ghi `Ruling:` vào ledger.

## 5. Các quyết định đã chốt (đừng hỏi lại)

- **G2 đạt trên cả 5 nền tảng** qua GitHub Actions, nhưng làm Windows trước. G2 thật chỉ kiểm trên Windows (VS Code và Antigravity), các nền tảng khác chỉ có CI build.
- **Publish** qua Release Please, lên VS Code Marketplace và Open VSX. Một version chung cho cả repo.
- **Quy ước commit:** Conventional Commits, scope là mã task.
- **G2 tự động** bằng Playwright `_electron`, bấm thật trong iframe webview, chọn phần tử qua `data-testid`.
- **Core ghi lại client** đã tạo task, trả lời quyền và quyết định review, bằng migration mới.
- **G2 chỉ bắt buộc 8 mục lõi.** Hai agent chạy song song và vòng review→sửa chỉ ghi lại. Riêng `--mock` phải đạt cả hai mục này.
- **Khi chạy G2 thật,** script được bấm Thử lại tối đa 1 lần cho mỗi subtask hỏng. Không được bấm Bỏ qua hay Giao agent khác.
- **UI chọn model để sang P4.**
- **G2 chạy bằng Claude và 9router,** không dùng Codex.
- **Chạy thật dùng `~/.orchestra` thật** của người dùng. `--mock` dùng `ORCHESTRA_HOME` tạm, truyền qua setting `orchestra.coreEnv`.

## 6. Thông tin môi trường hữu ích

- **Antigravity IDE:** `C:\Users\kuon\AppData\Local\Programs\Antigravity IDE\Antigravity IDE.exe`, là bản fork của VS Code 1.107.
- **Claude Code CLI không có trong PATH.** File chạy nằm ở `~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe`.
- **9router-acp:** `C:\Users\kuon\code\9router-acp`. Lệnh `node dist/cli.js --check` phải thoát `0`. Chỉ đọc kết quả lệnh, không đọc config hay key.
- **`gh`** đăng nhập với tài khoản `kuon-bui`. Repo `kuon-bui/orchestra-ext` đang public và còn trống.
- **Model của 9router:** xem `docs/handover-g1-d.md` §3.1 và §6.
  - `deepseek-web/*` không gọi công cụ.
  - `ag/gemini-3.8-flash-high` hay báo `model_unavailable`.
  - `preferredModel` chỉ nhận model có trong `modelTiers`.
- **Lệnh chạy test dài:** nên chạy ở chế độ nền. Người dùng từng dừng một lệnh `pnpm test` chạy lâu ở chế độ thường.

## 7. Khi xong

- Báo bằng chứng G2 (bảng `evidence.mjs`, ảnh chụp, hash, task ID) rồi **chờ người dùng xác nhận G2**. Không tự tuyên bố G2 đạt. Chưa được làm P3.
- Cập nhật `docs/handover-p2r.md` và `docs/decisions.md`. Xoá workspace `.superpowers/sdd/2026-11-17-p2-g2/` sau khi đã review xong cả nhánh.
