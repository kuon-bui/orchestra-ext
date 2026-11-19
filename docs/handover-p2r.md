# Bàn giao: P2 tới cổng G2

Viết ngày 2026-11-17, cập nhật ngày 2026-11-18 sau đợt sửa P2.18 (G2 đã đạt) và P2.19. Đây là **điểm bắt đầu cho người làm P2**, thay cho `docs/handover-p2.md`. File cũ có nhiều câu đã sai, ví dụ "G1 đã hoàn tất" từ ngày 3/11. Chỉ dùng file cũ để tra lịch sử commit P2.1/P2.2.

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1–§3, rồi làm theo §4.

Spec: `docs/superpowers/specs/2026-11-17-p2-g2-design.md`. Plan: `docs/superpowers/plans/2026-11-17-p2-g2.md`. Hướng dẫn dùng và phát hành: `docs/usage-vscode.md`.

---

## 1. Trạng thái

- **G1 đạt** (người dùng xác nhận 2026-11-17). Bằng chứng ở `docs/handover-g1-d.md` §7. Agent dùng là Claude và 9router, không dùng Codex.
- **G2 đạt.** Người dùng xác nhận ngày 2026-11-18, dựa trên ba lần chạy thật (Claude và 9router, chấm bằng `scripts/g2/evidence.mjs`):

| IDE | Task | Repo hash | Thư mục kết quả |
|---|---|---|---|
| VS Code | `01M7P5AH1E190YHPFGPCBB0K3M` | `beca77e5fad74235` | `dist/g2-results/vscode-1794966363731` |
| VS Code | `01M7P7229WF829ASWFZ63REC58` | `f50ac37e692d2859` | `dist/g2-results/vscode-1794968183924` |
| Antigravity | `01M7P5T0704XRX45AVCWMDYKM7` | `00abac8c630e379d` | `dist/g2-results/antigravity-1794966863949` |

- **Các lần chạy thật hỏng hoặc dở dang, và nguyên nhân:**
  - Lần 1: SEA không chứa adapter ACP của Claude (`command_not_found: claude-agent-acp`). Sửa ở P2.15.
  - Lần 4: task tự dừng vì vượt ngân sách $5 mà board không có cách tiếp tục. Sửa ở P2.17 (nút Pause/Resume, nhập ngân sách mới).
  - Lần 5: hết hạn mức 5 giờ của Claude. Không phải lỗi sản phẩm.
- **Đổi config theo yêu cầu người dùng:** `agents.9router.modelByKind.review = gcli/grok-4.6`. Trước đó có lúc là `ag/gemini-3.8-flash-high`, model này trả `model_unavailable`.
- **Nhánh:** `main`. Đợt P2.18 kết thúc ở `2bc441a`, đã push lên `origin/main` (CI xanh trên 3 hệ điều hành). Các commit P2.19 nằm trên đó, **chưa push**: push là việc của controller sau khi người dùng duyệt.
- **P2.19** (sau P2.18, `2bc441a` đã push): đóng các mục còn lại của review cuối (phát lại lịch sử không sinh thông báo cũ, giới hạn khởi chạy lại core, manifest cho Marketplace, các mục nhỏ). Chi tiết ở `docs/decisions.md` và báo cáo `.superpowers/sdd/2026-11-17-p2-g2/task-15-report.md`. Chưa push.
- **HEAD sau P2.18 và cả HEAD sau P2.19 chỉ mới chạy G2 `--mock`** (VS Code mặc định, VS Code `--scenario g2-ide-budget`, Antigravity mặc định; thư mục ở `.superpowers/sdd/2026-11-17-p2-g2/final-fix-wave-report.md` và `task-15-report.md`). Nên chạy một lần thật ngắn (smoke) trước khi publish, vì P2.18 và P2.19 đổi cách kết nối lại, cách tải Claude Code và cách board xử lý sự kiện phát lại.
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
| P2.12 | Driver Playwright G2 cho VS Code và Antigravity, có `--mock`; đường Thử lại, giữ nguyên trạng thái khi hỏng | `753f4bf`, `e669d1c`, `5d180b9` |
| P2.13 | CI, Release Please, build 5 VSIX, publish | `cc753e0` |
| P2.14 | Hướng dẫn dùng VS Code, cài đặt phát hành, bàn giao | `5206214` |
| P2.15 | Core đóng kèm chạy adapter ACP của Claude, không cần `node_modules`; tìm hoặc tải binary Claude Code | `91a253d` |
| P2.16 | Thông báo native của IDE: duyệt ngay trên thông báo hoặc mở board | `ed6c157` |
| P2.17 | Pause/Resume trên board, tăng ngân sách sau khi dừng vì ngân sách | `13374d5` |
| P2.18 | Sửa sau review toàn nhánh (bảo mật setting, kết nối lại, phát lại sự kiện, thời điểm tải Claude Code, CI ghim SHA, Node 25.9 cho SEA, README, giấy phép MIT) | xem `git log` |
| P2.19 | Phát lại lịch sử theo `lastSeq`, giới hạn 5 lần khởi chạy lại core trong 5 phút, manifest Marketplace (category, icon, bỏ `private`), các mục nhỏ | xem `git log` |

  P2.1–P2.4 là phần P2 cũ (web-ui, extension, tới `8831738`), xem §2.
- **Kiểm chứng P2.18:** `pnpm typecheck && pnpm lint && pnpm test` trước mỗi commit; số liệu ở báo cáo đợt sửa. Integration test trên VS Code thật (`test:integration`) không nằm trong lệnh này.

## 2. P2 đã có gì

| Phần | Đã có |
|---|---|
| `packages/web-ui` | `HostBridge` (VS Code, IntelliJ, mock), RPC client, store Zustand đồng bộ theo `seq`, i18n vi/en, build tĩnh. Từ P2.9: nút Thử lại, Bỏ qua, Giao agent khác, Dừng run, và `data-testid` cố định. |
| `packages/vscode` | `CoreManager` tự khởi chạy core SEA đóng kèm (hoặc `orchestra.corePath`), setting `orchestra.coreEnv`, báo `clientName` theo tên IDE, `BoardViewProvider` có CSP và nonce, diff ảo `orchestra-git:`, status bar, `connectChatHosts`, `@orchestra` participant, `McpServerDefinitionProvider`. |
| Core | Ghi lại client (`client_kind`, `client_name`) cho `task.create`, `permission.respond`, `review.decide`. |
| Đóng gói | `pnpm run package:vsix` tạo `dist/vsix/orchestra-<version>-<target>.vsix` cho nền tảng hiện tại. CI build đủ 5 nền tảng. |
| G2 | `scripts/g2/run-g2.mjs` (driver), `scripts/g2/evidence.mjs` (chấm). |
| Phát hành | `.github/workflows/ci.yml`, `.github/workflows/release-please.yml`, `.github/workflows/publish.yml`, `release-please-config.json`, `.release-please-manifest.json`. Chưa chạy lần nào trên GitHub. |

Commit P2 ban đầu (2026-11-02..04) kết thúc ở `8831738`. Plan cũ: `docs/superpowers/plans/2026-11-02-p2-web-ui.md`, `docs/superpowers/plans/2026-11-02-p2-vscode-extension.md`.

## 3. Khoảng trống còn lại

### 3.1. Trước khi publish

- Chạy một lần G2 thật ngắn trên HEAD sau P2.19 (xem §1). Phải báo trước vì tốn hạn mức. P2.19 lại đổi cách kết nối lại và cách board xử lý lần phát lại, và chỉ mới chạy `--mock`.
- Đặt `publisher` thật trong `packages/vscode/package.json` (đang là `orchestra`, tên tạm).
- Bật **Allow GitHub Actions to create and approve pull requests** (Settings, Actions, General) để Release Please mở được PR.
- Cấu hình OIDC trusted publishing cho publisher trên https://marketplace.visualstudio.com/manage (repo `kuon-bui/orchestra-ext`, workflow `.github/workflows/publish.yml`), rồi đặt biến repo `VSCE_OIDC=true`. Chưa đặt thì release bỏ qua bước Marketplace kèm cảnh báo.
- Thêm secret `OVSX_PAT` (Open VSX chưa có OIDC). Chi tiết ở `docs/usage-vscode.md` §4.1.
- CI sau P2.19 chưa chạy trên GitHub (chưa push). Kiểm cả 3 hệ điều hành xanh sau khi push.
- Đã xong ở P2.19: category hợp lệ (`AI`, `Chat`, `Other`), bỏ `"private": true`, icon PNG 128×128 trong VSIX. Nên xem icon trên trang Marketplace sau lần publish đầu (nét xanh trên nền trong suốt).

### 3.2. Để sang P4 (người dùng quyết 2026-11-17)

- UI chọn model: `models` khi tạo task, `plan.forecast` ở màn Duyệt kế hoạch, `run.model_changed`, `model` và `modelTiers` ở màn Agent.
- Vì vậy G2 không ghim được model như G1. Task chạy theo cấu hình mặc định.
- web-ui vẫn chưa gọi `transcript.get` và `config.get`.

### 3.3. Phát hành

- Push và publish đều cần người dùng cho phép.
- Publish chỉ xảy ra khi người dùng merge PR do Release Please mở.
- G2 thật chỉ kiểm được trên Windows. macOS và Linux chỉ có CI build và test mock.

## 4. Việc tiếp theo

1. Controller trình đợt P2.19 cho người dùng duyệt, rồi mới push.
2. Sau khi push: kiểm CI xanh trên 3 hệ điều hành và job `package-win`.
3. Chạy smoke G2 thật trên HEAD mới (khi người dùng cho phép), rồi làm các việc ở §3.1 trước lần publish đầu.
4. **Phase tiếp theo là P3. P3 cần người dùng:** người dùng quyết phạm vi và thứ tự trước khi bắt đầu.

## 5. Bài học từ G1 nên mang sang P2

- **Task có thể kẹt.** `orchestra run --yes` không xử lý subtask `failed`, và task đứng ở `running` mãi. UI phải cho thấy trạng thái này rõ và có lối ra (đã có từ P2.9).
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
pnpm run build:sea                                 # SEA cho nền tảng hiện tại → dist/sea/ (cần Node 25.9)
pnpm run package:vsix                              # VSIX cho nền tảng hiện tại → dist/vsix/
node scripts/g2/run-g2.mjs --ide vscode --mock --dev   # G2 với agent giả (cần GUI)
node packages/core/src/cli/main.ts agents          # sức khoẻ agent và danh sách model
node scripts/g1/evidence.mjs "<sample repo>"       # chấm G1
node scripts/g2/evidence.mjs "<sample repo>"       # chấm G2
```
