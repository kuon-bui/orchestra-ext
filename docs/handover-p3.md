# Bàn giao P3: IntelliJ + agy, cổng G3

Tài liệu này nối tiếp `docs/handover-p2r.md`. Nó ghi trạng thái sau P3 (nhánh `feat/p3-g3`, tách từ `main` ở `b4fa4c2`), cách kiểm lại, và những việc còn lại cho P4.

- Thiết kế: `docs/superpowers/specs/2026-11-18-p3-g3-design.md`.
- Kế hoạch theo task: `docs/superpowers/plans/2026-11-18-p3-g3.md`.
- Mọi quyết định và điểm lệch so với kế hoạch: mục P3.1–P3.13 trong `docs/decisions.md`.

---

## 1. Trạng thái

- **G3 đã được người dùng xác nhận ngày 2026-11-19.**
  - Lần chạy thật dùng agy và 9router, `scripts/g3/run-g3.mjs`, đạt 8/8 mục bắt buộc.
  - Bằng chứng nằm ở `dist/g3-results/real-1795074045233` (không commit), task `01M7SC10N2T3T6CM2ZQTXMJ8KG`, repo hash `60511712d51cabf9`.
- **Agent đối tác của agy trong G3 là 9router, không phải Claude.** Đây là quyết định của người dùng ngày 2026-11-19, ghi ở `G3_PARTNER` trong `e2e/helpers/g3-task.ts`.
- **Kiểm chứng lần cuối:**
  - `pnpm run typecheck`, `pnpm run lint` sạch.
  - `pnpm test`: 1824 pass, 3 skip.
  - `cd intellij && ./gradlew test`: 110 test.
  - G3 `--mock` PASS, hồi quy G2 `--mock --dev` PASS.
- **Chưa push.** Các job CI mới (`intellij` trong `ci.yml` và `release-please.yml`) chưa chạy lần nào. Lần chạy đầu sẽ là khi mở PR.

### Commit

| Task | Commit | Nội dung |
|---|---|---|
| P3.1 | `8f67b41` | Probe `agy acp`, ghi lại mode và model của agy |
| P3.2 | `7a28d1c` | Agent `agy` dựng sẵn qua ACP |
| P3.3 | `89b2f47` | Ghi lại client nào duyệt kế hoạch (`approved_by_kind/_name`, migration 009) |
| P3.4 | `baf713a` | Ghi file trợ lý chat và shim chuyển vào core (`chatHosts.preview/apply`) |
| P3.5 | `986a095` | Bridge IntelliJ cho web-ui, `host.prefillTask` |
| P3.6 | `a4692fe` | VS Code dùng RPC chat-host của core, sửa MCP provider, điền sẵn task |
| P3.7 | `a910b16` | Khung plugin IntelliJ, setting, kết nối core |
| P3.8 | `fbf204d` | Tool window JCEF với web-ui dùng chung, diff native |
| P3.9 | `05979be` | Thông báo, status bar, action, kết nối trợ lý chat trong IntelliJ |
| P3.10 | `f2e7ac8` | Tải core với bảng checksum nhúng, job CI và release |
| P3.11 | `b2742dc` | Task G3, bảng chấm, `scripts/g3/evidence.mjs` |
| P3.12 | `1b4297d`, `3b2176e`, `54b1486`, `a34bf9b` | Diff file mới thêm trong IntelliJ; driver G3; nhắc reviewer trong cùng session; đối tác 9router |
| P3.13 | `6c4d300`, (commit sửa sau review) | Tài liệu; sửa theo review toàn nhánh |

---

## 2. Đã làm (tóm tắt)

- **agy qua ACP.**
  - Agent `agy` dựng sẵn chạy `agy acp`. Core tìm `agy.exe`/`agy` trên PATH, rồi `~/.gemini/bin`.
  - Mode `plan` cho run chỉ đọc, `default` cho run sửa code. Không bao giờ `auto`, không bao giờ `--dangerously-skip-permissions`.
  - `HeadlessAdapter` chuyển sang P4.
- **Core:**
  - `plans.approved_by_*`: biết kế hoạch được duyệt từ client nào.
  - `chatHosts.preview/apply`: kiểm hết rồi mới ghi; từ chối nếu file đổi sau lúc xem trước.
  - Shim là bản sao của core kèm `orchestra.version`. Core cũ không ghi đè shim mới.
  - `RunManager.followUp`: một prompt nhắc trong cùng session. Review engine dùng nó khi lượt review không có kết quả nào.
- **web-ui:** bridge IntelliJ (`window.cefQuery`/`window.orchestraReceive`, `?host=intellij`), và `host.prefillTask`.
- **VS Code:**
  - Lệnh Connect/Disconnect Chat Assistants gọi RPC của core.
  - Báo "core cũ hơn extension" thay vì lỗi `-32601`.
  - MCP provider chạy thẳng file core.
  - New Task from Selection điền sẵn mô tả.
- **IntelliJ (`intellij/`):**
  - Kotlin, IntelliJ Platform Gradle Plugin 2.20.1, `sinceBuild` 261.
  - Board JCEF nạp từ host giả `http://orchestra.localhost/`. Dùng chung core qua `core.lock`.
  - Diff bằng `DiffManager`; thông báo, status bar, action; setting cấp ứng dụng.
  - Bản phát hành tải core với bảng SHA-256 nhúng.
  - CI: test Kotlin, `buildPlugin`, `verifyPlugin`. Release: zip có bảng checksum, đưa vào `SHA256SUMS`.
- **G3:**
  - `scripts/g3/run-g3.mjs` mở IntelliJ sandbox (`gradlew runIdeForG3`) và VS Code trên cùng repo mẫu, bấm qua board, chụp ảnh, ghi `run.json`.
  - Chấm bằng `scripts/g3/evidence.mjs`.
  - `--mock` dùng mock `9router` và `agy`.
- **Tài liệu:**
  - `docs/usage-intellij.md` (mới).
  - `docs/usage-vscode.md` §2.4 (kết nối trợ lý chat).
  - `docs/spec.md`: mục 1, 5, 10, 11, 12, 14, 15.
  - `docs/roadmap.md`: P3 và P4.

---

## 3. Kiểm lại

```
pnpm install
pnpm run typecheck && pnpm run lint && pnpm test
cd intellij && ./gradlew test && cd ..
pnpm run build:web && pnpm run build:sea && pnpm run build:vscode
node scripts/g2/run-g2.mjs --ide vscode --mock --dev   # G2 PASS
node scripts/g3/run-g3.mjs --mock                      # G3 PASS
```

- Không test nào trong `pnpm test` hay `./gradlew test` được gọi agent thật, mở IDE thật hay dùng mạng.
- Cách kiểm cho agy: đếm file trong `~/.gemini/antigravity-cli/conversations` trước và sau khi chạy test; số phải không đổi. Sau các lần chạy G3 thật, số này là 29.
- Chạy G3 thật (`node scripts/g3/run-g3.mjs`, không có `--mock`) dùng agy và 9router thật trên `~/.orchestra` thật, nên phải hỏi người dùng trước.
- Trong lúc chạy, không ai được bấm trong hai IDE.

---

## 4. Những điều cần biết

- **agy:**
  - Không báo token hay chi phí. Ngân sách task không tính phần của agy.
  - Khi một lệnh bị từ chối trong lượt chỉ đọc, agy kết thúc lượt với câu trả lời rỗng. Core nhắc một lần trong cùng session; cách này đã chạy với agy thật.
  - Tài khoản bị hạn chế thì mọi lượt trả về thông báo của dịch vụ, nhưng health check vẫn báo khoẻ.
- **IntelliJ sandbox lần đầu** (G3, `runIde`):
  - Tour "Meet the Islands Theme" và tour người dùng mới là hộp thoại modal. Chúng chặn `invokeLater(nonModal)` của plugin, nên diff không mở.
  - Tắt bằng `-Dide.experimental.ui.onboarding=false` và `-Dide.newUsersOnboarding=false` (khoá registry).
  - README tự mở là một Advanced Setting, nên phải ghi vào `advancedSettings.xml`. Trang Markdown preview của nó làm Playwright không thấy board.
- **Playwright với JCEF:** chỉ nên có một trang JCEF, là board. `connectBoard` chờ tối đa 2 phút, rồi báo các trang CDP đang thấy.
- **Đường dẫn sandbox** trong dòng lệnh JVM viết bằng `/`. Tìm pid IDE theo `-Didea.config.path=`.
- **Kết nối của plugin** (sửa sau review toàn nhánh, decisions P3.13): mọi lời gọi `CoreSupervisor.connection()` đồng thời dùng chung một lần thử. Board chỉ dùng `currentOrPending()`, không bao giờ tự mở lần thử mới. Tải core bị huỷ thì dừng ở `Failed` cho tới khi người dùng bấm Retry hoặc mở board.
- **Plugin Verifier** ở máy dev: "Compatible" với IntelliJ IDEA 2026.1.5. Bản `recommended()` (2026.3) chưa tải được ở máy dev; CI sẽ là lần chạy đầu.

---

## 5. Còn lại cho P4

Đã ghi ở `docs/roadmap.md` P4:

- `HeadlessAdapter` và FR-13.
- JetBrains Marketplace và ký plugin.
- UI chọn model.
- Kết nối trợ lý chat ở phạm vi người dùng, và tự phát hiện trợ lý đã cài.
- Nhận ra thông báo dịch vụ của agy (ví dụ tài khoản bị khoá) và báo trong health check.
- Xem lại mode `plan` cho run chỉ đọc của agy, và health check của agy (mỗi lần kiểm mở một session thật).
- Kiểm tay trên DataGrip 2026.2 (spec P3 §5.7, chỉ ghi lại): cài zip, mở board, tạo task, mở diff. Việc này chưa làm.
