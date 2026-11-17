# Bàn giao: P2 tới cổng G2

Viết ngày 2026-11-17, cập nhật sau P2.13. Đây là **điểm bắt đầu cho người làm P2**, thay cho `docs/handover-p2.md`. File cũ có nhiều câu đã sai, ví dụ "G1 đã hoàn tất" từ ngày 3/11. Chỉ dùng file cũ để tra lịch sử commit P2.1/P2.2.

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1–§3, rồi làm theo §4.

Spec: `docs/superpowers/specs/2026-11-17-p2-g2-design.md`. Plan: `docs/superpowers/plans/2026-11-17-p2-g2.md`. Hướng dẫn dùng và phát hành: `docs/usage-vscode.md`.

---

## 1. Trạng thái

- **G1 đạt** (người dùng xác nhận 2026-11-17). Bằng chứng ở `docs/handover-g1-d.md` §7. Agent dùng là Claude và 9router, không dùng Codex.
- **G2 chưa đạt.** Chỉ người dùng được xác nhận G2. Không tự tuyên bố.
- **Nhánh:** `main`, HEAD `cc753e0`. Repo chưa có remote, chưa push gì.
- **Task P2 đã xong:**

| Task | Nội dung | Commit |
|---|---|---|
| P2.5 | Conventional Commits và cấu hình Release Please | `0ba6d76` |
| P2.6 | Core ghi lại client đã tạo task, trả lời quyền, quyết định review | `cf89267` |
| P2.7 | Extension tự khởi chạy core đóng kèm, báo tên IDE | `5f63abd` |
| P2.8 | Store web-ui: hành động cho subtask hỏng, huỷ run, kiểm agent, thông báo | `7a564f1` |
| P2.9 | Nút retry/skip/reassign/stop trong web-ui, `data-testid` ổn định | `a7c6cfb` |
| P2.10 | VSIX theo nền tảng, chứa core SEA | `aa8f940` |
| P2.11 | Checklist G2 và script bằng chứng `scripts/g2/evidence.mjs` | `1af7ced` |
| P2.12 | Driver Playwright G2 cho VS Code và Antigravity, có `--mock` | `753f4bf` |
| P2.13 | CI, Release Please, build 5 VSIX, publish | `cc753e0` |

  P2.1–P2.4 là phần P2 cũ (web-ui, extension, tới `8831738`), xem §2.
- **G2 `--mock` (agent giả, không tốn hạn mức) in `G2 PASS` trên cả hai IDE ngày 2026-11-17:**
  - VS Code: `dist/g2-results/vscode-1794906236698`.
  - Antigravity: `dist/g2-results/antigravity-1794906217484`.
  - Chấm nghiêm: 8 mục bắt buộc, cộng song song hai implement và vòng review→sửa.
- **P2.12 còn sửa ba lỗi sản phẩm** mà lần chạy mock lộ ra:
  - web-ui import barrel `@orchestra/protocol`. Ajv trong barrel làm hỏng CSP của webview nên board trắng. Nay import `@orchestra/protocol/errors`.
  - `CoreManager` không bao giờ đăng ký nhận sự kiện của core. Nay gọi `events.subscribe` sau `hello`.
  - Store của web-ui đọc task id sai chỗ trong sự kiện state-change.
- **G2 thật (Task 9: Claude và 9router, trên VS Code rồi Antigravity) chưa chạy.** Chờ người dùng cho phép, vì tốn hạn mức.
- **Kiểm chứng (2026-11-17):** `pnpm typecheck && pnpm lint && pnpm test` thoát `0` trước commit docs (số liệu chi tiết ở báo cáo task). Integration test trên VS Code thật (`test:integration`) không nằm trong lệnh này.

## 2. P2 đã có gì

| Phần | Đã có |
|---|---|
| `packages/web-ui` | `HostBridge` (VS Code, IntelliJ, mock), RPC client, store Zustand đồng bộ theo `seq`, i18n vi/en, build tĩnh. Từ P2.9: nút Thử lại, Bỏ qua, Giao agent khác, Dừng run, và `data-testid` cố định. |
| `packages/vscode` | `CoreManager` tự khởi chạy core SEA đóng kèm (hoặc `orchestra.corePath`), setting `orchestra.coreEnv`, báo `clientName` theo tên IDE, `BoardViewProvider` có CSP và nonce, diff ảo `orchestra-git:`, status bar, `connectChatHosts`, `@orchestra` participant, `McpServerDefinitionProvider`. |
| Core | Ghi lại client (`client_kind`, `client_name`) cho `task.create`, `permission.respond`, `review.decide`. |
| Đóng gói | `pnpm run package:vsix` tạo `dist/vsix/orchestra-<version>-<target>.vsix` cho nền tảng hiện tại. CI build đủ 5 nền tảng. |
| G2 | `scripts/g2/run-g2.mjs` (driver), `scripts/g2/evidence.mjs` (chấm). |
| Phát hành | `.github/workflows/ci.yml`, `.github/workflows/release-please.yml`, `release-please-config.json`, `.release-please-manifest.json`. Chưa chạy lần nào trên GitHub. |

Commit P2 ban đầu (2026-11-02..04) kết thúc ở `8831738`. Plan cũ: `docs/superpowers/plans/2026-11-02-p2-web-ui.md`, `docs/superpowers/plans/2026-11-02-p2-vscode-extension.md`.

## 3. Khoảng trống còn lại

### 3.1. Trước khi chạy G2 thật

- Đường "Thử lại một lần" của driver chưa từng được chạy (run mock không có subtask hỏng).
- Khi G2 thất bại, driver đóng IDE và kill core. Spec §5.5 yêu cầu dừng và giữ nguyên mọi thứ. Cần sửa hoặc chấp nhận rồi ghi lại.
- Console của IDE ghi `Expected 'label' to be a non-empty string.` từ một contribution của extension. Lỗi này có từ trước, chưa tìm ra nguồn.

### 3.2. Để sang P4 (người dùng quyết 2026-11-17)

- UI chọn model: `models` khi tạo task, `plan.forecast` ở màn Duyệt kế hoạch, `run.model_changed`, `model` và `modelTiers` ở màn Agent.
- Vì vậy G2 không ghim được model như G1. Task chạy theo cấu hình mặc định.
- web-ui vẫn chưa gọi `transcript.get` và `config.get`.

### 3.3. Phát hành

- Workflow chưa từng chạy trên GitHub. Push và publish đều cần người dùng cho phép.
- Lần publish đầu cần người dùng: đặt `publisher` thật trong `packages/vscode/package.json` (đang là `orchestra`, tên tạm), thêm secret `VSCE_PAT` và `OVSX_PAT`, rồi merge PR do Release Please mở. Chi tiết ở `docs/usage-vscode.md` §4.1.
- G2 thật chỉ kiểm được trên Windows. macOS và Linux chỉ có CI build và test mock.

## 4. Việc tiếp theo

1. **Người dùng quyết** có chạy G2 thật không (Task 9). Mỗi lần chạy phải báo trước, vì tốn hạn mức. Cân nhắc xử lý §3.1 trước.
2. Chạy G2 thật bằng Claude và 9router: `node scripts/g2/run-g2.mjs --ide vscode --vsix <file>`, rồi `--ide antigravity`. Chỉ bấm Thử lại tối đa 1 lần cho mỗi subtask hỏng, ghi vào bằng chứng. Không bấm Bỏ qua hay Giao agent khác.
3. Báo bằng chứng (hash, task ID, thư mục kết quả) rồi chờ người dùng xác nhận G2. Sau đó mới sang P3.
4. Push lên `kuon-bui/orchestra-ext` (repo public) và kiểm CI xanh trên 3 hệ điều hành: chỉ khi người dùng đồng ý.

## 5. Bài học từ G1 nên mang sang P2

- **Task có thể kẹt.** `orchestra run --yes` không xử lý subtask `failed`, và task đứng ở `running` mãi. UI phải cho thấy trạng thái này rõ và có lối ra (§3.1).
- **Model của 9router:**
  - Các model `deepseek-web/*` kết thúc lượt mà không gọi công cụ nào, nên không dùng được làm agent.
  - `ag/gemini-3.8-flash-high` hay báo `model_unavailable`. Selector tự chuyển sang model khác.
  - `preferredModel` chỉ nhận model có trong `modelTiers` của config. Planner đã bỏ `gcli/grok-4.5`, vì model này router có nhưng `modelTiers` không có.
- **Reviewer không chạy được test.** Run review ở chế độ `read_only`, nên policy từ chối `npm test`. Reviewer chỉ đọc code. UI nên hiện rõ các câu hỏi quyền bị policy từ chối, để người dùng hiểu vì sao.
- **Chi phí:** run G1 có `budget.warning` ở 84% của $5. Màn hình nên hiện sự kiện budget (`budget.warning`, `budget.exceeded`).
- **Claude Code CLI không có trong PATH.** File chạy nằm ở `~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe`. Khi lặp qua MCP, dùng `--mcp-config` tạm và `--strict-mcp-config` thay cho `claude mcp add`, để không sửa cấu hình của người dùng.

## 6. Quy tắc

- `docs/conventions.md`:
  - TDD.
  - Mỗi task một commit theo Conventional Commits, mã task nằm trong scope (ví dụ `feat(P2.5): …`).
  - Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Làm trên nhánh hiện tại. Push và publish chỉ khi người dùng yêu cầu rõ.
- **Không test nào được gọi agent thật hay mạng.** Không chạy agent thật khi người dùng chưa cho phép, và phải báo trước khi tiêu hạn mức.
- **Không dùng Codex** nếu chưa hỏi lại người dùng.
- **Credential và config:**
  - Không đọc, copy hay lưu credential: `~/.codex/auth.json`, config và API key của 9router-acp, `.env.spike`.
  - `~/.orchestra/config.json` chỉ được đọc phần `agents`, `modelTiers` và `permissions`. Không sửa khi người dùng chưa đồng ý.
- Chỉ sửa repo `9router-acp` khi người dùng yêu cầu.
- Publish (Open VSX, Marketplace) và push đều phải hỏi trước.
- Bằng chứng G2 phải lấy từ DB, git và IDE thật. Ghi đúng hash và task ID. Không tự tuyên bố G2 đạt.

## 7. Lệnh

```bash
pnpm typecheck && pnpm lint && pnpm test           # toàn bộ, gồm mock web-ui/vscode và e2e mock
pnpm run build:web                                 # web-ui tĩnh
pnpm run build:vscode                              # extension → packages/vscode/dist/
pnpm --filter orchestra-vscode test:integration    # VS Code thật (cần GUI)
pnpm run build:sea                                 # SEA cho nền tảng hiện tại → dist/sea/
pnpm run package:vsix                              # VSIX cho nền tảng hiện tại → dist/vsix/
node scripts/g2/run-g2.mjs --ide vscode --mock --dev   # G2 với agent giả (cần GUI)
node packages/core/src/cli/main.ts agents          # sức khoẻ agent và danh sách model
node scripts/g1/evidence.mjs "<sample repo>"       # chấm G1
node scripts/g2/evidence.mjs "<sample repo>"       # chấm G2
```
