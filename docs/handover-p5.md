# Bàn giao P5: agent headless làm reviewer, bốn sửa nhỏ sau P4

Tài liệu này nối tiếp `docs/handover-p4.md`. Nó ghi trạng thái sau khi viết xong code P5 (nhánh `feat/p5`, tách từ `feat/p4-g4` ở `81c537d`), cách kiểm lại, và việc còn lại (một lần chạy với CLI headless thật, cổng P5, push và PR). Đọc xong file này là đủ để một agent mới tiếp tục, không cần hỏi lại.

- Thiết kế (thắng kế hoạch khi mâu thuẫn): `docs/superpowers/specs/2026-11-21-p5-design.md`.
- Kế hoạch theo task: `docs/superpowers/plans/2026-11-21-p5.md`.
- Mọi quyết định nhỏ và điểm lệch so với kế hoạch: các mục `(P5.x, …)` ở cuối `docs/decisions.md`.
- Người dùng nói "cứ làm luôn" (2026-11-21): các quyết định không ghi "người dùng chốt" là của người viết tài liệu và đã ghi vào decisions. Điều người dùng chốt: agent headless **chỉ làm reviewer chỉ đọc**.

---

## 1. Trạng thái

- **Code P5.1 → P5.10 xong và đã qua review từng task.** P5.11 (tài liệu và file này) xong ở commit `docs(P5.11)`. Review toàn nhánh (2026-11-24) đã có một đợt sửa (`fix(P5)` và `docs(P5)` ở bảng dưới). Còn phần còn lại của P5.12 (full test, gradle, driver mock, chờ người dùng xác nhận) do controller chạy.
- **Cổng P5 chưa đạt và chưa được người dùng xác nhận.** Không ai được tự tuyên bố đạt.
- **Chưa có lần chạy nào với CLI headless thật.** Mọi test dùng CLI giả (`packages/core/src/agents/headless/test-cli.mjs`, `e2e/fixtures/headless-reviewer.mjs`).
- **Chưa push.** `feat/p5` không có upstream. Repo `kuon-bui/orchestra-ext` là công khai, nên phải hỏi người dùng trước khi push và mở PR.
- **G4 thật của P4 vẫn chưa chạy** (xem `docs/handover-p4.md` §4): P5 chỉ gác nó lại, không thay nó.
- IntelliJ (Kotlin) không đổi trong P5.
- Thay đổi giao thức đều là bổ sung (`task.continue.clearModels`, `task.state_changed.clearedModels`, `AgentConfig` thêm `answerPath`/`healthArgs`); `PROTOCOL_VERSION` vẫn là 1.

### Commit

| Task | Commit | Nội dung |
|---|---|---|
| Tài liệu | `8d9e7cf`, `e8ec710` | Thiết kế, kế hoạch |
| P5.1 | `fe4b071` | Cấu hình agent headless (`answerPath`, `healthArgs`, timeout, `droppedRoles`) |
| P5.2 | `2e78a26`, `d0f9224` | `findJsonInText` chuyển sang `util/find-json.ts`; parser output headless |
| P5.3 | `3c81d86`, `27b7d30` | `HeadlessAdapter` và `HeadlessSession`; sửa vòng 1 (không spawn sau abort lúc setup, `done` trước lỗi spawn, `HeadlessNoAnswerError`) |
| P5.4 | `2abe6c3` | Registry dựng adapter headless; `subtask.retry`/`reassign` cần vai trò implementer |
| P5.5 | `1d898d4` | e2e reviewer headless (agent `mock-hrev`), kể cả ca reviewer sửa file |
| P5.6 | `5fd9deb` | `task.list`: một truy vấn events cho task `failed` cũ |
| P5.7 | `6d00df4` | `AgentRegistry.needsProbe()`, scheduler bỏ vòng health thừa |
| P5.8 | `39a5934`, `45b8780` | Timeline chỉ render lại run đổi (`reuseTimeline`, memo); handler ổn định |
| P5.9 | `9b1ff70` | `task.continue` `clearModels` (core, RPC, MCP) |
| P5.10 | `952749c` | Hộp thoại Chạy tiếp có bước "Pinned models" |
| P5.11 | `fcb5858`, `06d01c8` | Tài liệu và file này; ghi rõ reviewer headless phải có trong `roles.reviewers` |
| P5.12 (sửa sau review cuối) | `e2d8561` | `fix(P5): headless agents never plan`: planner từ chối agent thiếu vai trò `planner`; `task.create`/`task.continue` kiểm `plannerAgent` |
| | `af42fe8` | `fix(P5): headless failure reasons carry the last stderr line`: `HeadlessExitError`, `HeadlessNoAnswerError` nêu `output`/`answerPath`, e2e reviewer thoát mã 1 |
| | `596422d` | `fix(P5): review minors`: lượt hỏi lại luôn kèm prompt đầu, `runs.pid` null, hint built-in, test `KIND_ORDER` |
| | `docs(P5)` | Sửa tài liệu cho khớp (spec, design, usage-vscode, decisions) và file này |

Dùng `git log 81c537d..HEAD` làm nguồn đúng.

---

## 2. Đã làm (tóm tắt)

- **Agent headless làm reviewer (FR-13).** `transport: "headless"`, mỗi `prompt()` chạy CLI một lần trong worktree. Trường cấu hình: `command`, `args`, `env`, `output` (mặc định `stream-json`), `answerPath` (mặc định `result`), `healthArgs`, `idleTimeoutSec`, `hardTimeoutSec`, `roles` (mặc định và duy nhất `reviewer`; vai trò khác bị bỏ kèm ghi chú trong `hint` của health). Prompt đi qua `{prompt}`, `{promptFile}` (file tạm ngoài worktree, xoá sau lượt) hoặc stdin. `healthArgs` thay `args` khi kiểm health; không có thì health chỉ kiểm lệnh tồn tại; health không bao giờ gửi prompt. Câu trả lời rỗng coi như không có; stdout giữ tối đa 16 MiB mỗi lượt. Mã thoát khác 0 thì run lỗi kèm mã thoát và dòng stderr cuối; mã thoát 0 không có câu trả lời (`json`/`stream-json`) thì `HeadlessNoAnswerError`. Thông điệp lỗi nêu mã thoát hoặc `output`/`answerPath`, kèm dòng stderr cuối. Lượt hỏi lại luôn gửi lại prompt đầu cùng câu trả lời trước (`(no answer)` khi lượt trước rỗng hoặc lỗi). Agent headless không bao giờ làm planner: planner làm task `failed` với lý do đọc được, `task.create`/`task.continue` từ chối `plannerAgent` thiếu vai trò `planner` (`InvalidParams`). Không báo chi phí (ngân sách bỏ qua). Chỉ đọc nhờ `keepReadOnly` sau run (hoàn tác thay đổi, không được thì run `failed`); lệnh CLI chạy ngoài worktree core không thấy, nên tài liệu khuyên bật chế độ chỉ đọc hoặc sandbox của CLI trong `args`, và dùng stdin hoặc `{promptFile}` trên mọi hệ điều hành (giới hạn độ dài dòng lệnh, không phải `cmd.exe`: core không chạy lệnh qua shell). Chi tiết: spec mục 5 (HeadlessAdapter) và mục 12, `docs/usage-vscode.md` §2.8.
- **`subtask.retry {agentId}` và `subtask.reassign`** từ chối `InvalidParams` agent lạ hoặc không có vai trò `implementer`.
- **Truy vấn N+1:** `task.list` suy `failedFrom`/`failedReason` của task `failed` cũ bằng một truy vấn mỗi 500 task.
- **Scheduler:** `needsProbe()` thay `ids().some(unknown)`; agy không được cần không còn làm tick chạy ba vòng `ensureHealth()` vô ích.
- **Timeline:** `reuseTimeline` giữ identity block/item không đổi; `ActivityLog`, `RunBlockView`, `ActivityLine` là `React.memo`; handler của màn chi tiết ổn định (`useStableHandler`, `useCallback` ở `App`).
- **Bỏ ghim model:** `task.continue` nhận `clearModels?: RunKind[]` (xoá trước khi gộp `models`; trùng loại với `models` hoặc loại lạ là `InvalidParams`; Engine kiểm trước mọi tác dụng phụ; payload `task.state_changed` có `clearedModels` khi một ghim thực sự bị bỏ). Hộp thoại Chạy tiếp có bước đầu "Pinned models" (Giữ / Bỏ ghim) khi task có ghim; vì vậy task có ghim luôn mở hộp thoại. MCP `orchestra_control` `continue` nhận `clearModels`. Core cũ bỏ qua tham số này.
- **Tài liệu:** `docs/spec.md` (FR-13, mục 5, 9, 12, kiểm thử), `docs/usage-vscode.md` §2.6 và §2.8, `docs/usage-mcp.md`, `docs/usage-intellij.md`, `docs/roadmap.md` (P5), `docs/decisions.md`.

---

## 3. Kiểm lại

```
pnpm install
pnpm run typecheck && pnpm run lint && pnpm test
cd intellij && ./gradlew test && cd ..
pnpm run build:web && pnpm run build:sea && pnpm run build:vscode
node scripts/g4/run-g4.mjs --mock                       # G4 mock PASS 7/7
```

- `pnpm run typecheck && pnpm run lint && pnpm test` sau đợt sửa review cuối (2026-11-24): thoát 0, **127 file test, 2118 pass, 3 skip** (2121 test; đếm hội thoại agy vẫn 28; lần chạy đầu hỏng một test vì `task-service.test.ts` tạo task với `plannerAgent: 'claude'` lạ, đã đổi sang `router`) (trước đợt sửa, sau P5.10: 127 file, 2107 pass, 3 skip). Trên Windows nó chạy khoảng 6 phút, nên chạy ở chế độ nền. P5.11 chỉ đổi tài liệu (chạy lại `typecheck` và `lint`). Gradle và driver mock G4 chưa chạy lại sau P5 (việc của P5.12).
- Chạy test tập trung: vào thư mục package rồi `pnpm vitest run <file>` (ví dụ `cd packages/core && pnpm vitest run src/agents/headless/`); dạng `pnpm vitest run packages/...` ở gốc không tìm thấy test. e2e: `cd e2e && pnpm vitest run core/headless-reviewer.test.ts`.
- **Đếm file hội thoại của agy** trong `~/.gemini/antigravity-cli/conversations` trước và sau `pnpm test`: **phải giữ 28** (các báo cáo task đều thấy 28). Đổi tức là có test đã chạm agy thật; dừng lại và tìm nguyên nhân. Không test nào được chạy CLI thật, agy thật hay dùng mạng.
- Test hay hỏng ngẫu nhiên trên Windows (EPERM khi dọn thư mục tạm, test nhạy với tải): xem `docs/handover-p4.md` §5. Trong P5 đã thấy `e2e/core` "4 pinned model unavailable" (EPERM) và "core restart mid-task" hỏng một lần; chạy riêng thì xanh.
- Bố cục thanh bên hẹp (~340 px) của bước "Pinned models" chưa được xem bằng mắt (web-ui không có test DOM); xem ảnh chụp của driver mock sau thay đổi UI, và bằng mắt khi chạy thật.

---

## 4. Việc còn lại

1. **Chạy một CLI headless thật (tuỳ chọn, phải hỏi người dùng trước).** Tốn hạn mức và chỉ người dùng biết CLI nào đã cài và đăng nhập (ví dụ Gemini CLI); chọn CLI cùng người dùng. Cấu hình `agents.<id>` theo mẫu ở `docs/usage-vscode.md` §2.8, chạy trên bản sao repo mẫu `e2e/fixtures/sample-repo` với implementer là agent đã có. Cần xác nhận: đối số chạy một lượt, `output` và `answerPath` đúng với định dạng thật, `healthArgs`, CLI có treo khi không có terminal không (nếu có thì mở lại việc `node-pty`, ngoài phạm vi P5), và CLI có tự chạy lệnh ngoài worktree không (rủi ro chỉ đọc ở spec mục 5). Lưu mẫu output thật làm fixture cho parser.
2. **P5.12, cổng P5** (controller): review cả nhánh, `pnpm run typecheck && pnpm run lint && pnpm test`, `./gradlew test`, đếm hội thoại agy (28), driver G4 mock 7/7, rồi **chờ người dùng xác nhận**.
3. **Push và mở PR (phải hỏi người dùng trước, repo công khai).** `feat/p5` tách từ `feat/p4-g4`, và PR #6 của `feat/p4-g4` vẫn đang mở, nên PR P5 nhắm `feat/p4-g4` làm base (khi PR #6 merge thì đổi base sang `main`). Sau khi mở PR, kiểm CI xanh trên cả ba hệ điều hành và các job IntelliJ.
4. **G4 thật của P4 vẫn chờ** (`docs/handover-p4.md` §4): hỏi người dùng khi nào chạy; P5 không thay đổi checklist.
5. Sau khi review xong cả nhánh, xoá workspace `.superpowers/sdd/2026-11-21-p5/` (git bỏ qua thư mục này).

---

## 5. Hoãn lại và góp ý nhỏ chưa sửa

**Ngoài phạm vi P5 (để sau):** agent headless làm planner hoặc implementer; `node-pty`; ghim model cho agent headless (`{model}` trong `args`); agent headless có sẵn trong cấu hình mặc định; cờ `hello.capabilities`; FR-14; thống kê theo agent; xuất báo cáo Markdown; probe agy chỉ `initialize` (cần agy thật). Các mục còn lại của `docs/handover-p4.md` §6 vẫn đúng, trừ bốn việc P5 đã làm (N+1, `needsProbe`, xoá ghim model, và `React.memo` cho timeline).

**Từ review toàn nhánh, ghi lại và chưa sửa:** tiến trình của một lượt hỏi lại (headless) bắt đầu sau `started_at` hơn 30 giây, nên `defaultVerifyRunProcess` không giết được tiến trình mồ côi của lượt hỏi lại sau khi core crash. Xác suất thấp (cần core crash đúng giữa lượt hỏi lại), để sau.

**Góp ý nhỏ từ review từng task (chưa sửa, theo task):**

- P5.1/P5.4: ghi chú `droppedRoles` không hiện ở health của agent headless chưa được tin cậy (tin cậy trước là hợp lý); `subtask.retry` không kiểm lại vai trò của agent đang được giao khi không truyền `agentId` (scheduler đã lọc).
- P5.3: `cancel()` không chờ tiến trình bị giết (RunManager lặp tới khi xong); chưa có test cho `close()` trong khoảng spawn, và chưa khẳng định thư mục prompt tạm đã mất sau khi setup bị huỷ; khẳng định "chưa gửi prompt" của test health yếu (health không có đường gửi prompt về mặt cấu trúc).
- P5.5: test approve thiếu ca đối chứng "không có cảnh báo hoàn tác"; khẳng định log không theo từng file.
- P5.6: test không xen kẽ sự kiện giữa các task, `failedFrom` giống nhau ở mọi task, ranh giới lô 500 chưa có test; `computeProgress` còn truy vấn `run.output` theo từng run (ngoài phạm vi).
- P5.7: `preferredAgent: "agy"` của kế hoạch đã duyệt vẫn không tính là "cần" (decisions P5.7).
- P5.8: ref được ghi trong lúc render ở `useStableHandler`, hook chưa có test riêng; không có test đếm số lần render (web-ui không có môi trường DOM); các lambda khác của `App` vẫn không ổn định (không tới `ActivityLog`).
- P5.9: fixture của test thứ tự kiểm ở engine không phải `main_repo_modified`/ngân sách; chưa có test engine cho trường hợp trùng loại qua `all`.
- P5.10: các chuyển bước có trạng thái (pins, planner, core) chưa có test (không có DOM).

---

## 6. Môi trường và bẫy

- Windows 11, Git Bash và PowerShell, Node 25, pnpm 11. Mọi bẫy ở `docs/handover-p4.md` §7 vẫn đúng.
- `.gitattributes` là `* text=auto eol=lf`: blob luôn LF. Trên máy này `docs/roadmap.md`, `docs/usage-intellij.md` và `docs/usage-mcp.md` ở working tree là CRLF (git cảnh báo khi chạm vào); giữ kiểu xuống dòng của từng file khi sửa, commit vẫn chuẩn hoá về LF.
- Test e2e không được import tĩnh file trong `packages/core/src` (lỗi `tsc -b` TS6307); import qua `new URL('../../packages/core/src/…', import.meta.url).href` hoặc `@orchestra/core`. Agent giả của harness e2e phải có id bắt đầu bằng `mock-` (vì thế reviewer headless trong e2e là `mock-hrev`).
- Tắt tiến trình: chỉ giết tiến trình của chính phiên; đừng giết mọi `orchestra-core.exe`.
- Không sửa `~/.orchestra/config.json` và không đụng `~/.orchestra/repos/*`.
- Commit theo Conventional Commits, scope là mã task, kết thúc bằng dòng `Co-Authored-By` ghi đúng model đã viết commit.
