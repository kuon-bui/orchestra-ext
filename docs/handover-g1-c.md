# Bàn giao: Giai đoạn C (viết lại script G1) và chuẩn bị Giai đoạn D

> **Cập nhật 2026-11-16:** Giai đoạn C đã xong. Người làm tiếp **bắt đầu từ `docs/handover-g1-d.md`**. File này giữ làm lịch sử: phát hiện khi viết script (§3) và bản sửa sau review (§6). Runbook ở §7 đã được thay bằng §5 của file mới.

Viết ngày 2026-11-16. Đây là **điểm bắt đầu cho người làm tiếp**. Tài liệu này nối tiếp `docs/handover-g1.md`. Lộ trình A–E, các quy tắc (§7) và định nghĩa G1 (§6) vẫn lấy theo file đó, ở đây không chép lại.

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1 và §2 trước, sau đó làm theo §4.

---

## 1. Trạng thái

- **Nhánh và HEAD:** `main` tại `fdc28e4`.
  - Working tree chỉ có `orchestra-ext.code-workspace` chưa track. File này của người dùng, không động vào.
- **Đã xong:**
  - Giai đoạn A (MS.R9–R12): `6a56c58`..`58970c1`.
  - Giai đoạn B (B.1–B.6): `f948d54`..`4801d88`, cộng commit vá review `fdc28e4`.
  - Phía repo 9router-acp: đã xong, working tree sạch, HEAD `a0dec31`.
- **Kiểm chứng gần nhất:** chạy sau B, ghi trong `handover-g1.md` §1. `pnpm typecheck && pnpm lint && pnpm test` thoát `0`: 1360 pass, 3 skipped.
  - Ngày 2026-11-16 **chưa chạy lại**. Nên chạy `pnpm test` một lần trước khi bắt đầu, mất khoảng 6–7 phút.
- **Đang làm:** Giai đoạn C, chưa bắt đầu. Hai script G1 vẫn là bản ngày 2026-11-04.
- **G1 chưa đạt. P2 vẫn tạm dừng.**

## 2. Việc của Giai đoạn C

Sửa `scripts/run-g1-real.mjs` và `scripts/test-g1-mcp.mjs` theo `handover-ms.md` §2.3 và `handover-g1.md` §5. Mục tiêu: lần chạy thật ở Giai đoạn D cho ra đủ bằng chứng G1, và không vi phạm quy tắc nào.

**Giai đoạn C không chạy agent thật.** Chỉ được:
- kiểm cú pháp bằng `node --check`;
- chạy thử với mock-agent (xem §4, C.5).

**Xong khi:**
- Mọi điều kiện ở §4 đã đạt.
- `pnpm typecheck && pnpm lint && pnpm test` vẫn xanh.
- Đã cập nhật bảng §8 của `handover-g1.md` và §6 của file này.

---

## 3. Những gì đã đọc được từ code (2026-11-16)

Phần này là kết quả đối chiếu code, để người làm không phải dò lại. Các số dòng tính tại `fdc28e4`.

### 3.1. Lỗi của hai script hiện tại

| # | Lỗi | Vị trí | Cách sửa |
|---|---|---|---|
| 1 | Copy `~/.codex/auth.json` sang `CODEX_HOME` tạm. **Vi phạm quy tắc credential** | `run-g1-real.mjs:12-19`, `test-g1-mcp.mjs:13-19` | Bỏ hẳn `CODEX_HOME` tạm. Codex dùng đăng nhập sẵn có của người dùng (xem §5, câu hỏi 1) |
| 2 | Không chạy `orchestra trust`. Verify bị chặn với lý do `untrusted_verify` | cả hai script | Chạy `orchestra trust --repo <repo>` sau khi ghi config, rồi `orchestra trust --repo <repo> --check` phải thoát `0` |
| 3 | Xoá sample repo và `CODEX_HOME` sau khi chạy | `run-g1-real.mjs:96-102`, `test-g1-mcp.mjs:151-158` | Không xoá gì. In đường dẫn sample repo và thư mục dữ liệu |
| 4 | Timeout cứng 180 s. Lần trước task cần 367 s, nên `finally` xoá `CODEX_HOME` khi core vẫn chạy | `test-g1-mcp.mjs:90` | Chờ tới trạng thái cuối. Nếu có ngưỡng an toàn (ví dụ 60 phút), khi hết giờ chỉ in hướng dẫn và **không dọn gì** |
| 5 | Hai script làm hai task khác nhau (multiply, divide). G1 yêu cầu "lặp lại **cùng task đó**" | `run-g1-real.mjs:63`, `test-g1-mcp.mjs:70-71` | Đưa task ra một module dùng chung (C.1) |
| 6 | `git.keepBranches: false` xoá các nhánh subtask, làm mất bằng chứng | config trong cả hai script | Bỏ dòng này. Mặc định là `true` (`config/defaults.ts:55`, xem `workspace-manager.ts:180`) |
| 7 | Config `.orchestra/orchestra.config.json` được ghi **sau** commit đầu tiên, nên repo chính có file chưa track. Khi đó tiêu chí "repo chính không đổi" bị nhiễu | sau `makeSampleRepo()` | Ghi config rồi commit nó vào `main` (`git add .orchestra && git commit`) **trước** khi chạy. Sau đó `git status --porcelain` phải rỗng |
| 8 | `allowCommands` có `pwsh *`, `powershell *`, `cmd *`. Các mục này cho phép mọi lệnh đi qua shell | config | Bỏ. Từ B.4, broker tự bóc một lớp `pwsh -Command`/`bash -lc` trước khi so allowlist. **Sửa 2026-11-16:** dùng mặc định (`config/defaults.ts:49`). Config repo không thêm được `node *`, `npm *`, `git *`, vì `tighten.ts` bỏ mọi lệnh không có sẵn trong config gốc (xem §6) |
| 9 | Script MCP dùng MCP SDK để gọi tool. G1 yêu cầu lặp lại **từ Claude Code CLI** qua `orchestra-mcp` | `test-g1-mcp.mjs` | Giữ script này làm bước kiểm tra trước (smoke) cho đường MCP. Bước G1 thật làm bằng `claude mcp add` (§7) |

### 3.2. Làm sao để Claude và Codex chạy song song

- Prompt của planner (`packages/core/src/orchestrator/prompts/plan.md`) **không** nhắc tới `preferredAgent` và không liệt kê agent. Trường này có trong schema `plan.v1` mà `ORCHESTRA_TASK.md` nhúng sẵn, nhưng planner hiếm khi tự điền.
- `Scheduler.choose` (`orchestrator/scheduler.ts:354-410`): khi subtask không có `preferredAgent`, scheduler chọn agent khỏe đang có **ít run nhất**. Khi số run bằng nhau, thứ tự trong `roles.implementers` quyết định.
  - Vì vậy, nếu có 2 subtask **độc lập** cùng `ready` và `implementers: ['claude', 'codex']`, thì S1 đi Claude, S2 đi Codex.
  - Claude có `maxConcurrent: 2`, nhưng vẫn ít được chọn hơn vì đang có 1 run so với 0 run của Codex.
- **Lần trước Codex không implement vì planner cho S2 phụ thuộc S1.** Như vậy điều kiện cần là kế hoạch có ≥2 subtask với `dependsOn: []` và `paths` không chồng nhau.
- **Cách làm đề xuất:** mô tả task phải nói rõ yêu cầu này. Có thể ghi thẳng: "chia đúng 2 subtask độc lập; S1 sửa `src/…`, S2 sửa `src/…` khác; nếu dùng trường `preferredAgent` thì S1 = `claude`, S2 = `codex`".
- **Cách dự phòng:** chạy chế độ `step`, sửa kế hoạch qua MCP tool `orchestra_update_plan` (RPC `plan.update`, `mcp/server.ts:239` có `preferredAgent`), rồi mới duyệt. CLI hiện không có lệnh sửa kế hoạch.
- Script phải **kiểm sau khi chạy**: đọc bảng `runs` xem có run `implement` của cả `claude` lẫn `codex`, và khoảng thời gian chạy có chồng lên nhau không.

### 3.3. Làm sao để có ≥1 vòng sửa

- Với agent thật, **không ép được một cách tất định**.
- Theo P1.7, `ReviewEngine` ép verdict thành `request_changes` khi còn lỗi blocker/major hoặc có tiêu chí `met:false`. Vậy cách duy nhất là đặt tiêu chí nghiệm thu chặt và dễ bị bỏ sót. Ví dụ:
  - ném `TypeError` với **thông điệp cụ thể** khi đối số không phải số hữu hạn;
  - JSDoc bắt buộc;
  - có test cho từng trường hợp biên (`NaN`, `Infinity`, chia cho 0).
- **Không giả lập vòng sửa.** Nếu lần chạy không có `request_changes` thì lần đó không tính là G1. Ghi lại và chạy lại; mỗi lần chạy lại vẫn phải hỏi trước nếu tốn hạn mức Codex.

### 3.4. Chi tiết môi trường

- **Phiên bản Node:** máy dev đang dùng Node `v25.9.0`. Script `.mjs` import thẳng `e2e/helpers/make-sample-repo.ts` và chạy `packages/core/src/cli/main.ts` nhờ Node tự bỏ kiểu TypeScript (type stripping). Giữ nguyên cách này.
- **Sample repo:** `makeSampleRepo()` copy `e2e/fixtures/sample-repo` vào `os.tmpdir()/orchestra-sample-*/sample-repo`, `git init` nhánh `main`, rồi commit một lần.
  - Repo này chỉ có `src/math.js`, `test/math.test.js` và `scripts/check-marker.mjs`.
  - Verify là `node --test`; `npm test` cũng gọi lệnh này.
- **Dữ liệu Orchestra:** nằm ở `~/.orchestra/repos/<repoHash>/` (`util/paths.ts:28`), với DB là `orchestra.db`.
  - Script dùng home mặc định, để agent `9router` trong `~/.orchestra/config.json` vẫn áp dụng khi chạy thử chung.
  - Mỗi sample repo mới có hash mới, nên dữ liệu cũ không bị ghi đè.
- **Config repo:** `sessionModes` hoặc `verify` ở config repo **bắt buộc phải `trust`** (`decisions.md`, mục G1 Phase B và P1.8).
  - Built-in `codex` đã có sẵn `sessionModes` (`read_only` → `read-only`, các mode còn lại → `workspace-write`), nên config repo không cần khai báo agent.
- **Hành vi của B.1–B.5 cần thấy được trong lần chạy thật:**
  - Codex đặt mode trước khi chạy. Nếu không đặt được thì báo lỗi `mode_unavailable`.
  - `permission_requests` có dòng của Codex (tức là Codex xin vượt sandbox).
  - `npm test 2>&1` không còn bị hỏi quyền.
  - Codex tự chạy những lệnh mà sandbox của nó cho phép. Người dùng đã chấp nhận điều này, nên đây **không** phải lỗi G1.

---

## 4. Task đề xuất cho Giai đoạn C

Mỗi task một commit, tiền tố `G1.C<n>: `, trailer theo `docs/conventions.md`, không push. Script không nằm trong bộ test vitest. Phần logic thuần (dựng config, đánh giá checklist) nên tách thành hàm để có thể viết test.

| Task | Nội dung | Kiểm |
|---|---|---|
| **C.1** | `scripts/g1/task.mjs`: hằng số task dùng chung (title, description theo §3.2–3.3, `--mode auto`), config repo (§3.1, mục 6–8), và hàm `prepareSampleRepo()`. Hàm này gọi `makeSampleRepo`, ghi rồi commit `.orchestra/`, chạy `orchestra trust --repo` và `--check` | `node --check`; `git status --porcelain` rỗng sau khi chuẩn bị |
| **C.2** | Viết lại `run-g1-real.mjs`: dùng C.1, bỏ `CODEX_HOME` tạm, bỏ dọn dẹp, không timeout. Cuối script in đường dẫn repo, `repoHash` và lệnh xem bằng chứng | `node --check` |
| **C.3** | Viết lại `test-g1-mcp.mjs` thành bản smoke cho MCP: cùng task với C.1, poll tới trạng thái cuối, xử lý được `awaiting_user_review` rồi `keep_branch`, không dọn dẹp. Sửa luôn chỗ parse `taskId` dễ vỡ (`text.match(/task ([A-Z0-9]+)/i)`) | `node --check` |
| **C.4** | `scripts/g1/evidence.mjs <repoPath>`: mở DB bằng `node:sqlite` với `readOnly: true`, in checklist G1 có ✅/❌, gồm: kế hoạch do Claude lập; ≥2 run `implement` của claude **và** codex chạy chồng thời gian; có `review` với `request_changes` rồi `fix`; `integration.result ok:true`; verify xanh; `keep_branch`; có `permission_requests` của Codex; `git status` sạch; danh sách nhánh `orchestra/*` | Viết test cho hàm đánh giá checklist trên DB giả hoặc DB của e2e mock |
| **C.5** | (Nếu được) Chạy thử C.2 và C.4 với mock-agent. Dùng `ORCHESTRA_HOME` tạm cùng agent trỏ tới mock-agent, theo `e2e/helpers/core-harness.ts:59-75` (`MOCK_AGENT_MAIN`, `ORCHESTRA_MOCK_SCENARIO_DIR`) với kịch bản `e2e/fixtures/scenarios/review-fix` | Script chạy hết vòng; `evidence.mjs` in đúng ✅ cho vòng sửa |
| **C.6** | Tài liệu: cập nhật `handover-g1.md` §8 (C xong), §6 của file này, và viết runbook D vào §7 nếu có gì thay đổi | — |

---

## 5. Câu hỏi cần người dùng trả lời trước Giai đoạn D

**Người dùng đã trả lời ngày 2026-11-16:**
1. **Model của Codex: giữ model trong `~/.codex/config.toml`.** Script không tạo `CODEX_HOME` tạm và không ghim model của Codex bằng `--model`.
2. **Hạn mức Codex: không cho phép.** Không có lần chạy nào được dùng Codex thật.
   - G1 cần Codex implement song song và review chéo, nên các bước 2–4 của runbook §7 **bị chặn** cho tới khi người dùng cho phép.
   - Giai đoạn C không bị ảnh hưởng, vì C không chạy agent thật.
   - Trước khi sang D, phải hỏi lại người dùng.
3. **9router: chạy thử chung ngay trong đợt D.**
   - Bước này chỉ dùng 9router, không cần Codex, nên có thể làm trước các bước bị chặn.
   - Vẫn báo cho người dùng ngay trước khi tiêu hạn mức.

Phần câu hỏi gốc giữ lại bên dưới để làm ngữ cảnh.

1. **Model của Codex.** Script cũ tạo `CODEX_HOME` tạm với `config.toml` rỗng, "để Codex dùng model chuẩn của ChatGPT". Lý do có thể là `~/.codex/config.toml` của người dùng đặt một model mà tài khoản ChatGPT không dùng được.
   - Khi bỏ `CODEX_HOME` tạm, Codex sẽ đọc config thật của người dùng.
   - Cần hỏi người dùng: giữ config hiện có, hay ghim model bằng `--model implement=codex:<model>` hoặc `--model review=codex:<model>`?
   - **Không tự đọc `~/.codex/`.**
2. **Hạn mức Codex:** người dùng cho phép tiêu hạn mức Codex cho bao nhiêu lần chạy? Lần chạy có thể phải lặp lại nếu không có vòng sửa (§3.3).
3. **9router:** chạy thử chung với 9router (`handover-ms.md` §6) cùng đợt D, hay làm riêng?

---

## 6. Trạng thái Giai đoạn C (người làm cập nhật)

| Task | Trạng thái | Commit / ghi chú |
|---|---|---|
| C.1 | ✅ xong | `ac4f6e6`: `scripts/g1/task.mjs` (title, description, config, prepareSampleRepo) |
| C.2 | ✅ xong | `ce8cff3`: viết lại `run-g1-real.mjs` (dùng task.mjs, bỏ CODEX_HOME và dọn dẹp, in evidence command) |
| C.3 | ✅ xong | `b334a46`: viết lại `test-g1-mcp.mjs` (dùng task.mjs, parse taskId chuẩn, timeout 60p, keep_branch) |
| C.4 | ✅ xong | `c249f1b`: `scripts/g1/evidence.mjs` và checklist evaluator + test unit |
| C.5 | ✅ xong | `3d30d2d`: test checklist trên mock-agent scenario `review-fix` |
| C.6 | ✅ xong | cập nhật tài liệu (`docs/handover-g1.md` và `docs/handover-g1-c.md`) |

### Sửa sau review ngày 2026-11-16 (`G1.D-fix`)

Review các commit `ac4f6e6..6688398` đối chiếu với DB thật. Kết quả ghi ở `handover-g1.md` §9. Các chỗ đã sửa:

- **Config repo (§3.1 mục 8 viết sai).**
  - Config repo không thể nới `defaultMode` hay thêm `allowCommands` (`config/tighten.ts`). Khối `permissions` cũ vì vậy bị bỏ, và implementer phải chờ 120 s cho mỗi lệnh `node --test`.
  - Config và task giờ nằm ở `e2e/helpers/g1-task.ts`; `scripts/g1/task.mjs` export lại từ đó.
  - Config chỉ còn `network: deny`. Task bảo agent chạy test bằng `npm test`.
  - Có test kiểm rằng config qua `loadConfig` mà không sinh cảnh báo (`e2e/core/evidence.test.ts`).
- **Agent và model (người dùng quyết ngày 2026-11-16).**
  - Claude và 9router thay Codex: S1 là `claude`, S2 là `9router` (`preferredModel: ds/deepseek-v4.1-flash`).
  - Ghim `plan=claude:opus` và `integrate_fix=claude:sonnet` (`TASK_MODELS`). CLI dùng `--model`, MCP dùng tham số `models`.
- **Checklist (`e2e/helpers/checklist.ts`).**
  - Chỉ xét task mới nhất, hoặc task chỉ định bằng `--task`.
  - Cặp agent truyền được bằng `--agents a,b`. Mặc định là `claude,9router`.
  - Tiêu chí 3: run fix phải cùng subtask và chạy **sau** review `request_changes`.
  - Tiêu chí 5: không subtask nào bị `skipped`.
  - Tiêu chí 6: phải có sự kiện `keep_branch`; task chỉ ở trạng thái `completed` thì không tính.
  - Tiêu chí 7: phải có `permission_requests` của agent thứ hai, và không có câu hỏi nào `decided_by: timeout`.
  - Tiêu chí 8: không còn lọc bỏ các dòng `.orchestra`.
- **`scripts/run-9router-real.mjs`.**
  - Ghim `plan=9router:ds/deepseek-v4-pro`, cho khớp với lần đã chạy.
  - Bỏ Codex, giữ đủ các trường `orchestration`, và mở DB ở chế độ chỉ đọc.

---

## 7. Runbook Giai đoạn D (chỉ chạy khi người dùng đã cho phép)

> Từ ngày 2026-11-16, G1 chạy với Claude và 9router (§6) và **không dùng Codex**. Trước khi tiêu hạn mức 9router hoặc Claude, phải báo người dùng.

1. Chạy `pnpm test`; phải xanh.
2. Chạy `node scripts/run-g1-real.mjs` (CLI). Chờ tới khi kết thúc.
3. Chạy `node scripts/g1/evidence.mjs <repoPath>`. Nếu còn tiêu chí ❌, ghi lại nguyên nhân và **hỏi người dùng** trước khi chạy lại.
4. Lặp lại **cùng task** qua Claude Code CLI:
   - Chuẩn bị sample repo bằng C.1 (`prepareSampleRepo`).
   - Thêm server: `claude mcp add orchestra -- node <repo>/packages/core/src/cli/main.ts mcp --repo <sampleRepo>` (xem `docs/usage-mcp.md`).
   - Trong Claude Code, yêu cầu tạo task với đúng title và description của C.1, mode `auto`, chờ xong, rồi chọn `keep_branch`.
   - Chạy `evidence.mjs` cho repo đó.
   - Có thể chạy `test-g1-mcp.mjs` trước để kiểm đường MCP.
5. (Nếu người dùng đồng ý) Chạy thử chung với 9router theo `handover-ms.md` §6. Trước đó, `node dist/cli.js --check` bên 9router-acp phải thoát `0`.
6. Báo bằng chứng cho người dùng theo `handover-g1.md` §6: các bảng DB, `git status` và `git branch`. **Không tự tuyên bố G1 đạt.** Giai đoạn E là việc của người dùng.
