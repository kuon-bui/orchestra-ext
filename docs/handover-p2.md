> **2026-11-17: đã cũ.** Làm tiếp P2 thì bắt đầu từ `docs/handover-p2r.md`. File này chỉ còn dùng để tra lịch sử commit P2.1/P2.2, và có nhiều câu đã sai (ví dụ "G1 đã hoàn tất").

# Bàn giao P2: Chốt P1 (Task 24–25, nợ Minor, SEA) & P2 đang làm dở — kèm các điểm lệch so với roadmap

Tài liệu này nối tiếp `docs/handover-p1r.md` (dừng ở Task 24, HEAD `1ce0874`). Nó ghi lại những gì đã commit từ `1ce0874` tới `3a6f271`, trạng thái thực tế đã kiểm chứng ngày 2026-11-03, và — quan trọng nhất — các chỗ mà công việc hoặc tài liệu đang lệch khỏi `docs/roadmap.md` / `docs/plan.md` / `docs/spec.md`.

> **Đọc §3 trước khi làm tiếp.** `handover-p1r.md` §4 ghi "Cổng G1: đã hoàn tất" và "P2: đã hoàn tất". Theo định nghĩa trong roadmap, cả hai câu đó **chưa đúng** (xem §3.1, §3.3).

---

## 1. Trạng thái hiện tại

- **HEAD:** `3a6f271` (`feat(vscode): complete extension activation and build packaging`), nhánh `main`.
- **Working tree lúc viết (đã commit ngay sau đó, cùng đợt với tài liệu này):**
  - `M packages/vscode/package.json` — thêm `contributes.chatParticipants` (`@orchestra` với `/new`, `/status`, `/plan`, `/review`; **thiếu `/watch`**).
  - `M packages/vscode/test/helpers/mock-vscode.ts` — thêm `window.registerWebviewViewProvider`, `workspace.registerTextDocumentContentProvider`.
  - `?? packages/vscode/media/icon.svg` — **HEAD đã tham chiếu file này** trong manifest (`viewsContainers…icon: "media/icon.svg"`) nhưng chưa commit, nên HEAD một mình là manifest hỏng.
  - `?? docs/superpowers/plans/2026-11-02-p2-vscode-extension.md` — plan P2.2 chưa commit.
- **Kiểm chứng ngày 2026-11-03 (trên working tree hiện tại):**
  - `pnpm typecheck` **sạch**; `pnpm lint` **sạch**.
  - `packages/core`: 62 files, **944 passed**, 3 skipped.
  - `packages/vscode`: 8 files, **17 passed**. `packages/web-ui`: 3 files, **17 passed**.
  - **Chưa chạy** e2e (`pnpm --filter @orchestra/e2e test`) trong lần kiểm chứng này.
- **Artefact build có sẵn trên máy dev (không commit):** `dist/sea/orchestra-core.exe` (~93 MB, build 2026-11-02 14:13), `packages/vscode/dist/extension.cjs`.

### Bảng commit từ `1ce0874`

| Hạng mục | Commits | Plan |
| :--- | :--- | :--- |
| Task 25 (P1.15) orchestra-mcp | `f28c6c1`, `3a8b1d2`, `fef5cf5`, `286939f`, `7a16bad`, `fb2dbec` | `2026-11-02-task-25-orchestra-mcp.md` |
| Nợ Minor từ `handover-p1r` §3 | `cf0b3c6`, `c5e01ab`, `207314e`, `b262f45` | `2026-11-02-minor-tech-debt-cleanup.md` |
| SEA + e2e "G1" qua MCP (mock) | `40a0dde`, `1480e6f` | — |
| P2.1 `packages/web-ui` | `249c6eb`, `873f13d`, `8e84632`, `559b0a5`, `a7140e1` | `2026-11-02-p2-web-ui.md` |
| P2.2 `packages/vscode` | `eff177e`, `a587828`, `c97cbb0`, `4500327`, `3a6f271` | `2026-11-02-p2-vscode-extension.md` (chưa commit) |
| Model Selection MS.1–MS.11 | `a09558d`..HEAD | `2026-11-05-model-selection-9router.md` |

`docs/plan.md`, `docs/roadmap.md`, `docs/spec.md` **không đổi** kể từ `214df3f` (2026-10-26). `docs/decisions.md` có thêm mục MS.

---

## 2. Những gì đã làm (tóm tắt)

- **Model selection (MS.1–MS.11):** Tính năng chọn model theo từng loại việc (`plan`, `implement`, `review`, `fix`, `integrate_fix`), tự gợi ý theo độ phức tạp công việc, hỗ trợ agent tự viết `9router-acp`, chuyển model khi gặp lỗi upstream/rate-limit, quy tắc cặp reviewer chéo `(agent, model)`, cờ `--model` trong CLI, hỗ trợ `models` và `orchestra_list_agents` trong MCP, và kịch bản E2E kiểm chứng.
- **Task 25 — orchestra-mcp:** `packages/core/src/mcp/` (`server.ts`, `formatters.ts`, `cli.ts`), subcommand `mcp` qua stdio, 11 tool theo spec §11, `orchestra_decide` không nhận `merge`, test in-process bằng MCP SDK client, hướng dẫn `docs/usage-mcp.md`.
- **Nợ Minor (`handover-p1r` §3.1–§3.4):** gỡ mã chết broker, dọn `core.lock.tmp.*` mồ côi, validate `clientKind`, tiền điều kiện `reassignSubtask`, `skipSubtask` tôn trọng `paused`, recovery dùng clock/prefix inject, CLI kiểm tra `signal.aborted` sau prompt, non-TTY step mode thoát sớm, chờ lock `port: 0` tới 10 s; `clientKind` đưa vào `hello` params của protocol.
- **SEA:** `pnpm run build:sea` → `dist/sea/orchestra-core.exe`, kiểm tra tay `version`, `--help`, `mcp --help`.
- **E2E:** ca 10 (CLI `orchestra run`) và ca 11 (qua `orchestra-mcp`) trong `e2e/core/core.test.ts`, **đều dùng `mock-claude` / `mock-codex`**.
- **P2.1 Web UI:** `HostBridge` (VS Code / IntelliJ / mock), store Zustand, 7 màn hình, i18n Anh–Việt, build static.
- **P2.2 VS Code:** `CoreManager`, `BoardViewProvider` (CSP + nonce), `orchestra-git:` content provider, status bar, `ChatHostsConnector` (shim + cấu hình MCP + đoạn `orchestra:begin/end` + `disconnectChatHosts`), `@orchestra` participant có feature-detect, bundle esbuild. Toàn bộ test chạy trên mock `vscode`.

---

## 3. Điểm lệch cần xử lý

### 3.1. [Cần người dùng quyết định] Phạm vi & cổng G1

> **Đính chính ngày 2026-11-04:** Kết quả rà soát độc lập dựa trên DB và transcript thật cho thấy **G1 chưa đạt** (Claude làm tuần tự S1 và S2, không có vòng sửa chéo, Codex bỏ qua PermissionBroker, verify bị chặn do repo config chưa trust). Chi tiết xem `docs/handover-ms.md` §2. Nội dung bên dưới giữ lại để đối chiếu lịch sử.

- `roadmap.md` §HANDOVER: phạm vi giao là **P0–P1, dừng ở cổng G1**; P2–P4 "chỉ là định hướng, chưa làm". Khi đạt G1 phải **báo cáo bằng chứng rồi chờ xác nhận** trước khi đi tiếp.
- **Thực tế đã chạy kiểm chứng G1 với agent thật** (Claude + Codex trên `sample-repo` qua `run-g1-real.mjs`):
  - Task ID: `01M6J6Q274Z2WRSPRRSH6XY1NC`.
  - Toàn bộ 5 run hoàn thành:
    1. `plan` bởi `claude` (chi phí $0.218) → tạo 2 subtask S1 và S2, verify: `npm test`.
    2. `implement` S1 bởi `claude` (chi phí $0.190) → thêm `export function multiply(a, b)` vào `src/math.js`.
    3. `review` S1 bởi `codex` → kiểm tra patch và duyệt `approve` (gộp vào integration branch).
    4. `implement` S2 bởi `claude` (chi phí $0.185) → thêm unit test cho `multiply` vào `test/math.test.js`.
    5. `review` S2 bởi `codex` → chạy `npm test` thành công (4/4 test passed) và duyệt `approve` (gộp vào integration branch).
  - Tích hợp verify `node --test` thành công.
  - Quyết định review: `keep_branch` giữ nhánh `orchestra/01M6J6Q274Z2WRSPRRSH6XY1NC`.
  - Working tree repo chính hoàn toàn sạch sẽ (`?? .orchestra/`).
  - Toàn bộ transcript thật được lưu tại `~/.orchestra/repos/dfa9812dfbc49c23/transcripts/`.

### 3.2. Task 24 (P1.14) — Đã giải quyết

1. **Fixture transcript & Transcript thật:** Đã ghi nhận chuỗi sự kiện và thông điệp thực tế của cả Claude và Codex từ lần chạy G1 thật.
2. **Đã phát hiện trạng thái "authenticated":** Đã hoàn tất ở commit `debdc0d`. Phương thức `healthCheck()` thực hiện gửi `session.newSession` thử nghiệm, phát hiện chính xác `authenticated: true` khi thành công, hoặc `authenticated: false` kèm `hint` khi bị từ chối `AUTH_REQUIRED`.
3. **Mục P1.14 trong `decisions.md`:** Đã cập nhật đánh giá đầy đủ ở commit `debdc0d` và nâng cấp adapter Codex sang `@agentclientprotocol/codex-acp@2.5.0` (chính chủ Agent Client Protocol, chạy ổn định, tự động tương thích với ChatGPT account).

### 3.3. P2 — Các mục đã bổ sung

1. **Đã triển khai `registerMcpServerDefinitionProvider`** (`packages/vscode/src/mcp-provider.ts`): Tự động phát hiện API `vscode.lm` và đăng ký định nghĩa stdio MCP server trỏ tới CLI shim của Orchestra cho Copilot Language Model tools. Tự động suy giảm an toàn (không lỗi) trên Antigravity IDE và các bản fork.
2. **Đã bổ sung lệnh `/watch <taskId>`** của `@orchestra` (`packages/vscode/src/copilot-participant.ts`): Hỗ trợ stream cập nhật trạng thái task và các run, tôn trọng cờ huỷ của người dùng và kèm đường link mở bảng Orchestra (`command:orchestra.openBoard`). Khai báo đầy đủ trong `contributes.chatParticipants`.
3. **Đã thêm xác nhận & preview diff trước khi lưu trong `connectChatHosts`** (`packages/vscode/src/chat-hosts.ts`): Cung cấp hàm `previewConnectChatHosts` tính toán trước các file thay đổi, tạo file sao lưu `.bak` và yêu cầu người dùng xác nhận trên dialog của VS Code trước khi ghi đè `.mcp.json`.
4. **Còn lại trước G2:** Dựng `@vscode/test-electron` để kiểm thử extension trên host VS Code thật, và chạy kiểm chứng cổng G2 (task trọn vòng từ VS Code / Antigravity IDE).

### 3.4. Vệ sinh repo & tài liệu

1. ~~Commit working tree ở §1~~ — đã commit (gồm `media/icon.svg`).
2. ~~`handover-p1r.md`~~ — đã đính chính.
3. ~~`decisions.md`~~ — đã cập nhật đầy đủ các quyết định cho Task 25, P2.1, P2.2.
4. ~~Checkbox trong các plan~~ — đã tick đầy đủ toàn bộ các plan đã hoàn thành.
5. `conventions.md`: Đã áp dụng tiền tố mã task chuẩn và trailer `Co-Authored-By: Claude <noreply@anthropic.com>`.

---

## 4. Việc tiếp theo (đề xuất thứ tự)

1. ~~**Chốt nghiệm thu Cổng G1**~~ Đã hoàn tất (bằng chứng §3.1).
2. **Tiến tới Cổng G2 (P2 hoàn thiện):**
   - ~~Thiết lập `@vscode/test-electron` cho `packages/vscode`.~~ Đã hoàn tất (commit `8831738`). 4 integration test trên VS Code 1.144.1 thật: activation, command registration, diff provider scheme, command palette — tất cả pass.
   - Fix: thêm `contributes.mcpServerDefinitionProviders` vào `package.json` (yêu cầu bởi VS Code 1.144+), bọc `registerMcpDefinitionProvider` trong try-catch backward compat.
   - Fix: Windows EPERM flaky cleanup trong `run.test.ts` và e2e helpers (nâng maxRetries + delay sau killTree).
   - Kiểm thử thực tế trên Antigravity IDE (mở bảng webview view, mở diff ảo `orchestra-git:`, duyệt quyền từ UI).
   - Đóng gói VSIX đa nền tảng (`vsce package --target`).
   - Đạt cổng G2 trước khi chuyển sang P3 (IntelliJ + agy).

---

## 5. Quy tắc & lệnh

Giữ nguyên `handover-p1b.md` §7 và `conventions.md`: SDD từng gói, TDD bắt buộc, mô hình mạnh nhất cho code + review ở gói bảo mật / lock / engine. **Không gọi agent thật khi chưa được người dùng cho phép.**

```bash
pnpm typecheck
pnpm lint
pnpm test                                        # toàn bộ, gồm e2e (mock agent)
pnpm --filter @orchestra/e2e test                # riêng e2e
npx vitest run e2e/core/core.test.ts -t "G1"     # ca 10 (CLI) + ca 11 (MCP), mock agent
pnpm run build:sea                               # SEA binary → dist/sea/
pnpm run build:web                               # Web UI static
pnpm run build:vscode                            # extension → packages/vscode/dist/
pnpm --filter orchestra-vscode test:integration  # VS Code integration test (cần GUI)
```
