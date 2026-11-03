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

`docs/plan.md`, `docs/roadmap.md`, `docs/spec.md` **không đổi** kể từ `214df3f` (2026-10-26). `docs/decisions.md` không có mục mới nào sau P1.14.

---

## 2. Những gì đã làm (tóm tắt)

- **Task 25 — orchestra-mcp:** `packages/core/src/mcp/` (`server.ts`, `formatters.ts`, `cli.ts`), subcommand `mcp` qua stdio, 11 tool theo spec §11, `orchestra_decide` không nhận `merge`, test in-process bằng MCP SDK client, hướng dẫn `docs/usage-mcp.md`.
- **Nợ Minor (`handover-p1r` §3.1–§3.4):** gỡ mã chết broker, dọn `core.lock.tmp.*` mồ côi, validate `clientKind`, tiền điều kiện `reassignSubtask`, `skipSubtask` tôn trọng `paused`, recovery dùng clock/prefix inject, CLI kiểm tra `signal.aborted` sau prompt, non-TTY step mode thoát sớm, chờ lock `port: 0` tới 10 s; `clientKind` đưa vào `hello` params của protocol.
- **SEA:** `pnpm run build:sea` → `dist/sea/orchestra-core.exe`, kiểm tra tay `version`, `--help`, `mcp --help`.
- **E2E:** ca 10 (CLI `orchestra run`) và ca 11 (qua `orchestra-mcp`) trong `e2e/core/core.test.ts`, **đều dùng `mock-claude` / `mock-codex`**.
- **P2.1 Web UI:** `HostBridge` (VS Code / IntelliJ / mock), store Zustand, 7 màn hình, i18n Anh–Việt, build static.
- **P2.2 VS Code:** `CoreManager`, `BoardViewProvider` (CSP + nonce), `orchestra-git:` content provider, status bar, `ChatHostsConnector` (shim + cấu hình MCP + đoạn `orchestra:begin/end` + `disconnectChatHosts`), `@orchestra` participant có feature-detect, bundle esbuild. Toàn bộ test chạy trên mock `vscode`.

---

## 3. Điểm lệch cần xử lý

### 3.1. [Cần người dùng quyết định] Phạm vi & cổng G1

- `roadmap.md` §HANDOVER: phạm vi giao là **P0–P1, dừng ở cổng G1**; P2–P4 "chỉ là định hướng, chưa làm". Khi đạt G1 phải **báo cáo bằng chứng rồi chờ xác nhận** trước khi đi tiếp.
- `roadmap.md` §3 / §6 định nghĩa G1 là chạy với **Claude và Codex thật**: Claude lập kế hoạch → Claude + Codex làm song song ≥2 subtask → review chéo có ≥1 vòng sửa → gộp → verify xanh → `keep_branch`; rồi **lặp lại từ Claude Code CLI qua `orchestra-mcp`** (`claude mcp add orchestra -- orchestra-core mcp`). `handover-p1b.md` §6.5 nhắc: **phải xin phép người dùng trước khi chạy** vì tốn hạn mức API.
- Thực tế: ca 10 và ca 11 chỉ chạy với mock agent. Đó là test hồi quy tốt cho G1 nhưng **không phải là G1**. G1 thật chưa được chạy, và P2 đã được làm khi chưa có xác nhận G1.
- **Quyết định của người dùng (2026-11-03):**
  - **Cho phép chạy agent thật với Claude** cho G1 trên `e2e/fixtures/sample-repo`.
  - **Tạm dừng P2 cho tới khi G1 đạt.** Mã P2 đã commit được giữ nguyên, không làm thêm.

### 3.2. Task 24 (P1.14) — làm chưa đủ so với `plan.md`

1. **Fixture transcript là dữ liệu tự viết**, không phải transcript thật. `e2e/fixtures/transcripts/{codex,claude}/*.jsonl` chỉ 4–5 dòng; `update-mapper.ts` không bị sửa. Test chỉ chứng minh mapper xử lý được hình dạng do người viết giả định. Fixture Codex còn đặt `diff` bên trong tool call `terminal/run`, khó giống output thật. Roadmap cho phép gọi agent thật ở P1.14 — nên **ghi transcript thật** (khi chạy G1 là dịp tốt) và thay fixture.
2. **Chưa phát hiện trạng thái "authenticated".** `plan.md` Task 24 yêu cầu "installed/authenticated detection"; commit `98f94e1` chỉ gắn `hint`, các nhánh lỗi của `healthCheck()` vẫn trả `authenticated: 'unknown'`.
3. **Mục P1.14 trong `decisions.md` có lý do không kiểm chứng được.** Nói `@agentclientprotocol/codex-acp@2.3.0` "gặp lỗi tải", nhưng `packages/core/package.json` luôn ghim `@zed-industries/codex-acp@0.16.0` từ P0.9, repo không có dấu vết từng thử 2.3.0. Câu "ưu tiên file `.cmd`" cũng không khớp code (`resolveBundledBin` chỉ gọi `which(...)`). Ngoài ra `handover-p1b.md` §6.1 ghi gói `@zed-industries/codex-acp` **đã deprecated** — quyết định giữ gói này cần lý do có bằng chứng, hoặc đánh giá lại.

### 3.3. P2 — còn thiếu so với roadmap/spec

`handover-p1r.md` ghi P2 "đã hoàn tất", nhưng so với `roadmap.md` §4 (P2) và `spec.md` §11:

1. **Không có `registerMcpServerDefinitionProvider`** cho Copilot (roadmap P2 "Kênh chat", spec §11 bảng tích hợp) — không tìm thấy trong `packages/vscode/src`.
2. **Thiếu lệnh `/watch`** của `@orchestra` (spec §11 liệt kê `/new`, `/status`, `/watch`, `/plan`, `/review`).
3. **`connectChatHosts` không hiện diff trước khi lưu** (spec §11, roadmap P2: "gộp cấu hình, hiện diff trước khi lưu") — `chat-hosts.ts` ghi thẳng file.
4. **Chưa có test trên IDE thật**: roadmap §6 yêu cầu `@vscode/test-electron` cho G2; hiện mọi test chạy trên mock `vscode`. Chưa chạy thử extension trong VS Code hay Antigravity.
5. **Cổng G2 chưa chạy** (task trọn vòng từ VS Code và Antigravity, duyệt quyền và diff trong IDE).
6. Độ phủ test mỏng: vscode và web-ui mỗi gói 17 test.

### 3.4. Vệ sinh repo & tài liệu

1. ~~Commit working tree ở §1~~ — đã commit (gồm `media/icon.svg`).
2. ~~`handover-p1r.md`~~ — đã thêm ghi chú trỏ sang tài liệu này, đính chính §4 mục 5–6, gỡ dấu đóng code thừa. §4 mục 2 (Task 24 "đã kiểm chứng") vẫn để nguyên; phần thiếu ghi ở §3.2.
3. `decisions.md` chưa có mục nào cho Task 25 và P2 (vd. định dạng output tool MCP, cách bridge webview ↔ core, vị trí shim, feature-detect chat API).
4. Checkbox trong các plan `docs/superpowers/plans/2026-10-29-task-24-*`, `2026-11-02-*` chưa được tick.
5. `conventions.md`: commit phải có tiền tố mã task (vd. `P1.15: …`) và trailer `Co-Authored-By: <model> <noreply@anthropic.com>`. 26 commit từ `1ce0874` dùng tiền tố conventional-commit và trailer `Co-authored-by: Copilot`. Không viết lại lịch sử (conventions cấm); chỉ áp dụng đúng từ commit tiếp theo.

---

## 4. Việc tiếp theo (đề xuất thứ tự)

1. ~~Hỏi người dùng hai quyết định ở §3.1~~ — đã có quyết định (xem §3.1).
2. ~~Dọn §3.4 mục 1–2~~ — đã commit working tree P2.2 và sửa `handover-p1r.md`.
3. Chạy G1 thật (đã được phép với Claude): chạy `orchestra run` trên sample-repo với Claude + Codex, rồi lặp lại qua Claude Code CLI + `orchestra-mcp`; lưu bằng chứng (lệnh, output chính, commit hash); **ghi lại transcript thật** để thay fixture Task 24 (§3.2.1); kiểm `git status` repo chính sạch.
4. Bổ sung Task 24 còn thiếu (§3.2.2 authenticated detection; §3.2.3 sửa `decisions.md`, đánh giá lại adapter Codex deprecated).
5. **Chỉ sau khi G1 đạt và người dùng xác nhận**, mới tiếp tục P2: bổ sung §3.3 mục 1–3, dựng `@vscode/test-electron`, chạy thử trong VS Code và Antigravity, rồi mới tới G2. Ghi các quyết định P2 vào `decisions.md`.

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
```
