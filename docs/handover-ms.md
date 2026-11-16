# Bàn giao: rà soát G1 thật (2026-11-04/05) và kế hoạch chọn model theo loại việc + 9router-acp

> **Từ ngày 2026-11-11, người làm tiếp bắt đầu từ `docs/handover-g1.md`.** File này giữ làm lịch sử và nguồn tham chiếu: bằng chứng G1 (§2), hợp đồng với 9router-acp (§4), bảng commit MS (§5), các bước chạy thử chung (§6).

Tài liệu này nối tiếp `docs/handover-p2.md` (HEAD `32504fb`). Nội dung gồm:
1. Kết quả rà soát độc lập ngày 2026-11-04, dựa trên DB và transcript thật trong `~/.orchestra/repos/*`. Kết quả này đính chính phần G1 trong `handover-p2.md`.
2. Thiết kế và kế hoạch đã được người dùng duyệt cho tính năng **chọn model theo loại việc**. Tính năng này phục vụ agent tự viết **9router-acp**.

Đây là handover **của repo Orchestra**. Phần việc bên repo 9router-acp có handover riêng (`C:\Users\kuon\code\9router-acp\docs\superpowers\handover-orchestra-integration.md`) và làm **song song** được. Hai bên gặp nhau ở §4 (hợp đồng) và §6 (điểm hẹn). §7 có hướng dẫn chạy bằng subagent.

> **Đọc §2 trước khi làm bất cứ việc gì liên quan tới G1 hoặc agent thật.** Câu "G1 đã hoàn tất" và "verify `node --test` thành công" trong `handover-p2.md` §3.1 là **sai**.

---

## 1. Trạng thái hiện tại

> **Cập nhật 2026-11-11:** đã xong MS.1–MS.11, `11fbd75`, MS.R1–MS.R8 (`9ee896d`) và MS.R9–MS.R12, làm ngay trên `main`. Các gạch đầu dòng về kiểm chứng ở dưới mô tả lúc bàn giao gốc (HEAD `32504fb`); kết quả kiểm chứng mới nhất ở §5.

- **HEAD:** `58970c1` (code MS.R12; tài liệu cập nhật ở commit sau), nhánh `main`. Lúc bàn giao HEAD là `32504fb`.
- **Working tree, chưa commit** vì người dùng chưa yêu cầu commit:
  - `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md`: thiết kế, đã duyệt.
  - `docs/superpowers/plans/2026-11-05-model-selection-9router.md`: kế hoạch MS.1–MS.11.
  - Chính file này (`docs/handover-ms.md`).
- **Kiểm chứng ngày 2026-11-04 trên HEAD `32504fb`:**
  - `pnpm typecheck`: sạch.
  - `pnpm test`: **82 file, 1115 pass**, 3 skipped (~195 s, gồm e2e mock).
  - `pnpm lint`: **đỏ (exit 2)**. ESLint quét vào `packages/vscode/.vscode-test/`, bản VS Code do test-electron tải về ở commit `8831738`, và không tìm thấy `@eslint/js` trong config của extension có sẵn trong đó. Sửa bằng cách thêm `'**/.vscode-test/**'` vào `ignores` ở `eslint.config.js:4`. Kế hoạch MS.11 đã có bước này.
- **Quy tắc đang áp dụng:** P2 (`packages/web-ui`, `packages/vscode`) **tạm dừng cho tới khi G1 thật đạt và người dùng xác nhận**, theo quyết định của người dùng ngày 2026-11-03. Dù vậy, sau ngày đó vẫn có 6 commit P2, từ `0f53d42` tới `8831738`. Không thấy bằng chứng người dùng đã xác nhận G1.

---

## 2. Rà soát G1 thật: bằng chứng và các lỗi phát hiện

Hai lần chạy với agent thật, dữ liệu còn trên máy dev:

| Lần chạy | Script | Task ID | Thư mục dữ liệu |
|---|---|---|---|
| CLI | `scripts/run-g1-real.mjs` | `01M6J6Q274Z2WRSPRRSH6XY1NC` (multiply) | `~/.orchestra/repos/dfa9812dfbc49c23` |
| MCP | `scripts/test-g1-mcp.mjs` | `01M6J772QTGYFKNHSPEYP7HZP6` (divide) | `~/.orchestra/archive/g1-mcp-2026-11-04-1a683cfaa6601689` (chuyển khỏi `repos/` ngày 2026-11-11) |

Sample repo của cả hai lần đã bị script xoá. Chỉ còn DB, transcript và log.

### 2.1. Đối chiếu với định nghĩa G1 (`docs/roadmap.md:145`)

| Tiêu chí | Thực tế | Kết quả |
|---|---|---|
| Claude lập kế hoạch | Có ($0.22) | ✅ |
| Claude **và** Codex làm **song song** ≥2 subtask | Claude làm cả S1 lẫn S2. S2 phụ thuộc S1 nên chạy tuần tự. Codex chỉ review | ❌ |
| Review chéo, **≥1 vòng sửa** | Codex review, nhưng cả hai subtask được `approve` ngay ở vòng 0 | ❌ |
| Gộp | Có | ✅ |
| **Verify xanh** | Event `integration.result {ok:false, reason:"untrusted_verify"}`: verify **không chạy**, vì script ghi config repo mà không chạy `orchestra trust`. Integrator chặn như vậy là đúng thiết kế | ❌ |
| `keep_branch` | Có, do `--yes` tự chọn | ✅ |
| Lặp lại **từ Claude Code CLI** qua orchestra-mcp | Thay bằng script MCP SDK, làm task khác. Task **kẹt ở `running`, S2 `blocked` (`no_reviewer`)** | ❌ |
| Repo chính không đổi | Không kiểm lại được, vì sample repo đã bị xoá | ⚠️ |

**Kết luận: G1 chưa đạt.**

### 2.2. Lỗi và rủi ro, theo mức nghiêm trọng

1. **[Đã sửa - Giai đoạn B (`f948d54`..`b7ef520`)] Codex bỏ qua PermissionBroker.**
   - Trong run `review` ở chế độ `read_only`, Codex tự chạy `pwsh … npm test` và tự ghi `ORCHESTRA_RESULT.json` bằng here-string. Việc này đi qua cơ chế "Guardian Review" riêng của Codex.
   - Bảng `permission_requests` không có dòng nào từ Codex. Xem transcript `01M6J6RKDAKAD5WBTEHPRGGRHE.jsonl` và `01M6J6TBRFTRQKSYH0NDB8AG5G.jsonl`.
   - `packages/core/src/agents/` không đặt session mode hay approval policy cho agent.
   - Hệ quả: `read_only`, `denyCommands` và `network: deny` **không có tác dụng với Codex**.
   - **Đã sửa:** thêm `sessionModes` cho `AgentConfigV1` (mặc định sẵn trên built-in `codex`, cấm `agent`/`agent-full-access`, bắt buộc `trust` ở config repo), đặt ACP `mode` trước `model` trong `AcpSession`, truyền `permissionMode` hiệu lực từ `RunManager`, và ghi giới hạn sandbox nội bộ của Codex vào `decisions.md`.
2. **Script G1 đọc và sao chép credential.**
   - `scripts/run-g1-real.mjs` và `scripts/test-g1-mcp.mjs` copy `~/.codex/auth.json` sang thư mục tạm.
   - Việc này vi phạm quy tắc "không đọc, không lưu credential của agent" trong roadmap.
3. **Script MCP tự làm hỏng lần chạy.**
   - Script chỉ chờ 180 s, trong khi task cần 367 s.
   - Khi hết giờ, khối `finally` xoá `CODEX_HOME` trong lúc core vẫn chạy nền.
   - Lượt review S2 sau đó lỗi `not_authenticated` (`CODEX_API_KEY … not set`), rồi S2 chuyển `blocked`.
4. **[Đã sửa - Giai đoạn B (`5559e68`)] Implementer không chạy được test.**
   - `npm test 2>&1` khớp `npm *` nhưng vẫn rơi vào bước hỏi quyền, có thể do phần chuyển hướng.
   - Chạy qua CLI không có TTY: lệnh bị tự từ chối.
   - Chạy qua MCP: không ai trả lời nên lệnh bị từ chối sau 120 s.
   - S2 vì thế tự báo `partial`.
   - **Đã sửa:** `canonicalizeAllowCommand` bỏ chuyển hướng stream an toàn (`[1|2]>&[1|2]`) và bóc tối đa 1 lớp bọc shell an toàn (`pwsh`/`powershell`/`bash`/`sh`/`zsh`/`dash`/`cmd`) cho `allowCommands`, `allow_always` và `verify` kế hoạch tự duyệt, giữ nguyên `denyCommands` và `isNetworkCommand`.
5. **Codex không báo chi phí** (`cost_usd = null`), nên BudgetTracker không tính được phần của Codex.
6. **Tài liệu lệch với code:**
   - `docs/decisions.md:117` vẫn ghi `@zed-industries/codex-acp@0.16.0`, trong khi `packages/core/package.json` là `@agentclientprotocol/codex-acp@2.5.0`.
   - `handover-p2.md` §3.1 vẫn có tiêu đề "[Cần người dùng quyết định]" nhưng nội dung lại ghi đã xong.
7. **[Đã dọn 2026-11-11] Dữ liệu còn sót:** task MCP `01M6J772…` kẹt ở `running`. Sample repo đã bị xoá nên `orchestra cancel` không chạy được. Theo yêu cầu của người dùng, cả thư mục dữ liệu (DB, transcript, log, worktree mồ côi) được chuyển nguyên sang `~/.orchestra/archive/g1-mcp-2026-11-04-1a683cfaa6601689` để giữ làm bằng chứng cho §2. Không xoá gì.

### 2.3. Cách làm lại G1 (đề xuất, chưa làm)

1. Sửa mục 2.2.1: đặt approval/sandbox mode của Codex theo vai trò khi mở session. Nếu adapter không hỗ trợ thì ghi rõ giới hạn vào `decisions.md`.
2. Viết lại script G1:
   - Bỏ việc copy `auth.json`.
   - Chạy `orchestra trust` trước khi chạy.
   - Chọn task có ≥2 subtask **độc lập**, dùng `preferredAgent` để Claude và Codex cùng làm.
   - Đặt tiêu chí nghiệm thu đủ chặt để buộc có ≥1 vòng sửa.
   - **Giữ** sample repo để kiểm tra `git status`.
   - Chờ task kết thúc, không đặt timeout cứng 180 s.
3. Lặp lại thật từ Claude Code CLI (`claude mcp add orchestra -- …`), theo `docs/usage-mcp.md`.
4. Báo bằng chứng cho người dùng và chờ xác nhận. Người dùng đã cho phép chạy Claude thật cho G1. **Hỏi trước khi tiêu hạn mức Codex.**

---

## 3. Tính năng mới: chọn model theo loại việc + 9router-acp

### 3.1. Bối cảnh

- **9router-acp** (`https://github.com/kuon-bui/9router-acp`, bản local tại `C:\Users\kuon\code\9router-acp`) do người dùng tự viết.
- Nó bọc `@agentclientprotocol/claude-agent-acp@0.95.0` và định tuyến LLM qua **9router**, một server tự host ở `http://127.0.0.1:20128`.
- Model chọn theo session bằng `session/set_config_option`, với `configId: "model"`. Sau khi đặt, phải kiểm `currentValue`.
- Tiền tố model: `cx/` OpenAI, `cc/` Anthropic, `ds/` DeepSeek, `gemini/` Google.
- README ghi 29/60 model hoạt động ở lần đo 2026-11-05.
- Lúc rà soát, 9router không chạy trên máy dev, nên chưa lấy được danh sách model thật.

### 3.2. Người dùng đã quyết

- Chọn model **cho từng loại việc** (`plan`, `implement`, `review`, `fix`, `integrate_fix`) **ngay lúc tạo task**.
- Loại nào không chọn thì Orchestra **tự gợi ý theo độ phức tạp**, cân giữa chất lượng, chi phí và tốc độ.
- **Tự gợi ý chỉ bật cho agent có khai báo `modelTiers`.** `claude` và `codex` mặc định giữ nguyên hành vi hiện nay.
- Thiết kế đã duyệt (2026-11-05). Kế hoạch đang được thực thi theo cách subagent-driven (xem §5). Người dùng **chưa trả lời có commit spec và plan không**.

### 3.3. Tài liệu

- Thiết kế: `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md`. §11 liệt kê các lựa chọn do agent tự quyết, người dùng duyệt chung chứ chưa duyệt từng mục.
- Kế hoạch: `docs/superpowers/plans/2026-11-05-model-selection-9router.md`, gồm 11 task `MS.1`–`MS.11`, có Global Constraints và Review Focus.

### 3.4. Tóm tắt thiết kế

- **Năm mức ưu tiên** (`modelSource`):
  1. `task`: model ghim lúc tạo task. Không tự đổi khi lỗi.
  2. `plan`: `preferredModel` do planner gợi ý cho từng subtask.
  3. `config`: `agents.<id>.modelByKind`.
  4. `auto`: gợi ý theo độ phức tạp.
  5. `default`: `agents.<id>.model`.
- **Theo độ phức tạp:** planner chấm `complexity` (`low|medium|high`) cho từng subtask. Độ phức tạp quy ra hạng model (`fast|balanced|quality`), rồi ra model cụ thể.
  - `plan` và `integrate_fix` luôn dùng hạng `quality`.
  - `review` tối thiểu hạng `balanced` và ưu tiên nhà cung cấp khác bên implement.
  - `fix` giữ model cũ, và nâng một hạng từ vòng bị trả về thứ hai.
- **Review chéo theo cặp `(agentId, model)`**, nên cùng agent 9router nhưng khác model vẫn hợp lệ.
- **Model lỗi:** cho nghỉ (cooldown) 600 s; mỗi khoá `(task, subtask, kind)` chuyển model tối đa 3 lần. Harness tự đổi model giữa run thì ghi lại và cho chạy tiếp.
- **Quyền:** luôn trả `allow_once` cho agent thay vì `allow_always`, và exclude `.claude/settings.local.json` khỏi worktree. Lý do: claude-agent-acp ghi file cấu hình quyền vào worktree, rồi file bị commit theo nhánh.
- **Giao diện:** CLI dùng `--model <kind>=[<agent>:]<model>`, kind gồm cả `all` (nhưng `all` không áp cho review). MCP dùng tham số `models`.
- **Ngoài phạm vi:** UI IDE (P2 tạm dừng), bảng giá theo model, đóng gói 9router-acp vào core.
- **Không được làm:** chạy model khác mà không ghi lại; đọc config hay API key của 9router.

### 3.5. Thứ tự task trong kế hoạch

| Task | Nội dung |
|---|---|
| MS.1 | Trường mới trong schema, kiểu RPC, migration `007` |
| MS.2 | `model-catalog`, sửa `allow_always`, exclude file quyền |
| MS.3 | Đặt và kiểm model trong ACP session; mock-agent hỗ trợ model |
| MS.4 | Ghi model trên run; `agents.list` trả model |
| MS.5 | `ModelSelector` |
| MS.6 | Reviewer theo cặp; `preferredModel` |
| MS.7 | Model cho mọi loại run; chuyển model khi lỗi |
| MS.8 | Planner thấy model; validate plan |
| MS.9 | Ghim model lúc tạo task |
| MS.10 | CLI và MCP |
| MS.11 | E2E (mock) và tài liệu |

Chạy thử với 9router thật: làm **sau** kế hoạch và **chỉ khi người dùng cho phép**. Trước đó, trong terminal của 9router-acp:
- Chạy `9router-acp --init`. Nếu chưa có config, spawn không tương tác sẽ thoát mã 1 ngay, không treo.
- Chạy `npm run build`.

### 3.6. Đối chiếu với toàn bộ repo 9router-acp (đọc ngày 2026-11-05)

Repo local `C:\Users\kuon\code\9router-acp`:
- HEAD `2135957`, working tree sạch.
- 45 test pass theo handover của repo đó.
- Mã nguồn chính: `src/launcher.ts` (`runCli`, `prepareLaunch`, `runAdapter`), `config.ts`, `models.ts`, `claude-settings.ts`, `adapter-env.ts`, `init.ts`.
- Tài liệu của repo: `docs/superpowers/HANDOVER.md` và spec `2026-10-24-9router-acp-design.md`.
- **Không đọc `.env.spike`**: file này chứa key thật của 9router.

**Hành vi thật đã đưa vào spec và plan MS** (spec §6.1, §6.2, §8; plan Task 3, Task 11):
- Trước đây spec và handover ghi rằng thiếu config thì wizard làm treo. **Câu đó sai.** Thực tế: không có config và stdin không phải TTY thì 9router-acp thoát mã 1 kèm hướng dẫn chạy `--init`.
- Mỗi lần spawn gọi `GET /v1/models` (timeout 10 s). Gọi lỗi thì dùng danh sách đã lưu lần trước; chưa có danh sách lưu thì thoát.
- `defaultModel` không còn trong danh sách thì 9router-acp từ chối khởi động, nên cả agent bị coi là không sẵn sàng.
- Sau khi đặt model, claude-agent-acp tự gửi lại `config_option_update` với model vừa đặt (có thể tới trước phản hồi). Orchestra phải bỏ qua thông báo lặp này.
- `set_config_option` gọi upstream thật để xác nhận model.
- Model chạy nền (`backgroundModel`, cho subagent haiku và tác vụ nhanh) không do Orchestra chọn. `usage_update._meta["_claude/model"]` cho biết model thật nhưng không dùng để báo đổi model.
- Picker còn đọc `<cwd>/.claude/settings*.json`.
- Combo chưa kiểm chứng và không khớp bảng hạng mặc định.
- Các agent 9router-acp dùng chung một server, một key và một file danh sách model.

**Phần việc bên repo 9router-acp được tách sang handover riêng**, làm song song với repo này:
- Handover: `C:\Users\kuon\code\9router-acp\docs\superpowers\handover-orchestra-integration.md`
- Plan: `C:\Users\kuon\code\9router-acp\docs\superpowers\plans\2026-11-05-orchestra-readiness.md`
- Gồm 3 task:
  - `defaultModel` chết vẫn khởi động, có cảnh báo;
  - thêm lệnh `--check [--json]`;
  - timeout ngắn khi đã có cache.
- Các mục khác (model nền theo session, nhãn sai) để sau, vì cần proxy luồng ACP.

Người làm bên Orchestra **không cần đợi** phần đó. Hai bên chỉ gặp nhau ở §4 (hợp đồng) và §6 (điểm hẹn).

---

## 4. Hợp đồng giữa hai repo

*(Nội dung giống hệt mục cùng tên trong `9router-acp/docs/superpowers/handover-orchestra-integration.md`. Đổi một điều ở đây thì phải sửa cả bên kia.)*

1. **Cách spawn:** Orchestra chạy `node <abs>/dist/cli.js`.
   - stdin không phải TTY; cwd là worktree tuyệt đối.
   - env = env của core cộng `agents.<id>.env` trong config Orchestra.
   - Orchestra có thể đặt các biến `NINEROUTER_*`, **trừ** `NINEROUTER_API_KEY`.
2. **stdout chỉ chứa ACP.** Log của launcher đi ra stderr. Orchestra hiển thị phần cuối stderr khi agent không khởi động được.
3. **Thiếu config khi chạy non-TTY:** thoát mã 1, stderr chứa đúng câu `Run "9router-acp --init" in a terminal to configure.`
4. **`session/new`** trả `configOptions` có một option `category: "model"` (id `"model"`). Các lựa chọn là model id của 9router cộng mục `default`, có thể được gom nhóm. Định danh là `value`, không phải `name`.
5. **`session/set_config_option` `{ configId: "model", value }`:**
   - Thành công: phản hồi có `configOptions[model].currentValue === value`. Trước phản hồi có thể có một `config_option_update` lặp lại đúng giá trị đó.
   - Fuzzy-match: `currentValue` khác `value`, Orchestra coi là lỗi.
   - Thất bại: lỗi JSON-RPC, chi tiết nằm ở `error.data.details`.
   - Lệnh này gọi upstream thật.
6. **Quyền:** client trả `allow_once`. Orchestra không bao giờ gửi `allow_always`, vì lựa chọn đó ghi `.claude/settings.local.json` vào worktree.
7. **Model chạy nền** là `backgroundModel` của 9router-acp. Orchestra không chọn được theo run (mục 2 trong bảng §3 của handover bên 9router-acp).
8. **Sau Task 1:** `defaultModel` chết vẫn khởi động được, có cảnh báo trên stderr. **Orchestra không được dựa vào việc khởi động thành công hay thất bại trong trường hợp này**, vì hai bên làm song song. Orchestra xử lý lỗi khởi động một cách chung chung.
9. **Sau Task 2:** `9router-acp --check [--json]` với mã thoát `0` ok, `2` config, `3` router, `4` default model. Orchestra **chỉ nhắc lệnh này trong tài liệu**, code không gọi nó.
10. **Orchestra không bao giờ đọc** `config.json`, `claude/settings.json` hay API key của 9router-acp.

Ghi chú cho người làm Orchestra:
- Mục 3, 4, 5 và 6 đã được phản ánh trong spec MS (§6.1, §6.2) và plan MS (Task 2, Task 3).
- Mục 8 và 9 chỉ ảnh hưởng tài liệu `docs/usage-9router.md` (MS.11). Nếu lúc viết MS.11 mà bên 9router-acp chưa xong, ghi cả hai hành vi và ghi rõ "từ bản có `--check`".

---

## 5. Việc tiếp theo

**Lộ trình chốt ngày 2026-11-11** (người dùng đã trả lời; spec và các plan MS đã commit):

| Giai đoạn | Nội dung | Cần người dùng cho phép? |
|---|---|---|
| A | MS.R9–R12 theo `docs/superpowers/plans/2026-11-10-model-selection-review-fixes-2.md` (đã sửa sau review ngày 2026-11-11), subagent-driven | Không |
| B | Chặn Codex bỏ qua PermissionBroker (§2.2.1); lệnh `npm test 2>&1` bị hỏi quyền (§2.2.4); **và** lỗi `implement-flow` chạy lại đúng model mặc định đã lỗi khi selector trả `null` (người dùng chọn sửa trong B). Cần spec và plan riêng | Không |
| C | Viết lại script G1 theo §2.3 | Không |
| D | Chạy thật: G1 qua CLI, lặp lại qua Claude Code + orchestra-mcp, và chạy thử chung với 9router (§6). Bên 9router-acp đã xong cả 3 task (`7c92c78`, `c538379`, `a0dec31`) | **Có** (hạn mức Codex, 9router) |
| E | Người dùng xác nhận G1, sau đó mới mở lại P2 | Có |

1. Việc nhỏ có thể gộp vào task gần nhất:
   - Sửa lint `.vscode-test` (đã nằm trong MS.11).
   - Cập nhật phiên bản codex-acp trong `decisions.md`.
   - Đính chính `handover-p2.md` §3.1.

Trạng thái MS (người làm cập nhật sau mỗi task):

| Task | Trạng thái | Commit |
|---|---|---|
| MS.1 | ✅ xong | `a09558d` |
| MS.2 | ✅ xong | `a0ec24a` |
| MS.3 | ✅ xong | `0856392` |
| MS.4 | ✅ xong | `35b0a2b` |
| MS.5 | ✅ xong | `5e49c8d` |
| MS.6 | ✅ xong | `a56a23f` |
| MS.7 | ✅ xong (1 vòng sửa sau review) | `c2d085c`, `f08cb71` |
| MS.8 | ✅ xong | `d74cafb` |
| MS.9 | ✅ xong | `3c72227` |
| MS.10 | ✅ xong | `308ebf8` |
| MS.11 | ✅ xong | `617820c` |
| Review fix | ✅ xong (1 vòng sửa sau review toàn nhánh) | `11fbd75` |
| MS.R1–R7 | ✅ xong (sửa 10 phát hiện review theo plan review-fixes) | `36c0341`..`6a60392` |
| MS.R8 | ✅ xong (cập nhật handover, decisions, usage-9router) | `9ee896d` |
| MS.R9 | ✅ xong (so cặp reviewer chuẩn hoá `null` thành `cfg.model`) | `6a56c58` |
| MS.R10 | ✅ xong (`plannerAgent` chọn agent cho pin `plan` thiếu agent) | `25f74d5` |
| MS.R11 | ✅ xong (`forecastPlan` chọn agent và model qua `ModelSelector`) | `2d05276` |
| MS.R12 | ✅ xong (`forecastCells` dùng chung CLI/MCP, báo lỗi dự báo, cập nhật handover) | `58970c1` |

### Review lại `d74cafb..11fbd75` (2026-11-09): đã sửa toàn bộ qua MS.R1–MS.R7

Phạm vi là MS.9, MS.10, MS.11 và `11fbd75`. Toàn bộ 10 phát hiện đã được khắc phục và kiểm thử qua `pnpm typecheck && pnpm lint && pnpm test` (87 test files, 1287 passed, 3 skipped, exit 0).

1. **[Đã sửa - MS.R3 `5ad8be3`, MS.R4 `2ae9aac`] Agent trong pin (`agent:model`) không được dùng để chọn agent.**
   - `Scheduler.choose`, `Scheduler.pickReviewer`, `Scheduler.pickImplementer`, `Planner` và `Integrator` đã áp agent ghim làm ứng viên duy nhất.
   - Bổ sung e2e test số 6 chứng minh agent ghim override `preferredAgent` của plan.
2. **[Đã sửa - MS.R6 `ed91783`] Schema MCP `orchestra_create_task.models`** (`mcp/server.ts:62`).
   - Dùng `z.partialRecord` để schema JSON không bắt buộc đủ mọi kind.
3. **[Đã sửa - MS.R6 `ed91783`] Dòng `run.started` trên CLI** (`cli/render.ts:81`).
   - `run.started` ghi `oldModel: string | null` khi có `fallbackFrom`. CLI in `switched from <oldModel|default>` hoặc `switched model`, không bao giờ in run ID.
4. **[Đã sửa - MS.R1 `36c0341`] `soleOffer` không lọc theo vai trò** (`model-pins.ts:106`).
   - `soleOffer` chỉ xét các agent có vai trò của loại việc (`ROLE_OF[kind]`).
5. **[Đã sửa - MS.R1 `36c0341`] Pin không ghi agent bỏ qua kiểm danh sách model** (`model-pins.ts`).
   - `offers()` chỉ dùng danh sách từ health nếu đã probe khác rỗng; nếu chưa có health mới dùng `modelTiers`.
6. **[Đã sửa - MS.R2 `02018c8`] `task.create` kiểm pin trên health mới nhất.**
   - `TaskServiceOptions.modelPins` chuyển sang async, Engine gọi `ensureHealth()` trước khi trả PinContext.
7. **[Đã sửa - MS.R5 `de9bf7a`] Bảng duyệt plan trên CLI** (`cli/run.ts:198`).
   - Cung cấp RPC `plan.forecast` tính toán thuần ở core và hiển thị đủ `complexity`, `tier`, `model` trên bảng plan CLI.
8. **[Đã sửa - MS.R5 `de9bf7a`] `formatPlanSummary` của MCP** (`mcp/formatters.ts:55`).
   - Dùng kết quả từ `plan.forecast` để hiển thị `complexity`, `tier`, `model` chính xác.
9. **[Đã sửa - MS.R6 `ed91783`] Fallback của mock-agent** (`mock-agent/src/scenario-select.ts`).
   - Chỉ fallback sang các file scenario mặc định khi `ORCHESTRA_TASK.md` không tồn tại; file lỗi/hỏng ném `ScenarioError`.
10. **[Đã sửa - MS.R7 `6a60392`] `pickReviewer` theo cặp** (`scheduler.ts:113-205`).
    - Phân biệt exclude cả agent (dạng chuỗi `agentId`) và exclude cặp (dạng object `{ agentId, model }`). Reviewer có `modelTiers` chạy model mặc định lỗi vẫn được thử model trong tier khi hết cooldown.

Phát hiện phụ:
- Bước 5 của `model-selector.ts` lặp lại phần kiểm `pair_conflict`.
- Khi model mặc định đang cooldown, selector trả `null`, nên agent chạy lại đúng model mặc định của nó.
- Test loại cả agent trong `scheduler.test.ts:778` thiếu assertion đối chứng.

Ledger `.superpowers/sdd/2026-11-05-model-selection-9router/` không còn trên đĩa ngày 2026-11-09.

### Review lại `11fbd75..9ee896d` (2026-11-10)

Phạm vi là các bản sửa `MS.R1`–`MS.R8`. Các phát hiện đã sửa qua `MS.R9`–`MS.R12` và kiểm thử qua `pnpm typecheck && pnpm lint && pnpm test` (87 test files, 1313 passed, 3 skipped, exit 0):

1. **[Đã sửa - MS.R9 `6a56c58`] Reviewer không có `modelTiers` có `model` chạy lỗi lại bị chọn tiếp với `model: null`.** (`scheduler.ts`)
   - `Scheduler.pickReviewer` chuẩn hoá `null` thành `cfg.model ?? null` ở cả hai phía khi so với cặp đã thử, và cập nhật docstring của `pickReviewer`.
2. **[Đã sửa - MS.R10 `25f74d5`] Pin `plan` không ghi agent (kể cả qua `all`) không lấy `plannerAgent`.** (`model-pins.ts`, `task-service.ts`)
   - `resolvePins` nhận `options.plannerAgent`, gán cho pin `plan` thiếu agent trước khi kiểm role và danh sách model mà không qua `soleOffer`.
3. **[Đã sửa - MS.R11 `2d05276`] Dự báo plan lệch với `Scheduler.choose` và `ModelSelector` lúc chạy.** (`plan-forecast.ts`, `rpc/server.ts`)
   - `forecastPlan` chọn agent theo luật `Scheduler.choose` (không xét health/chỗ trống) và chọn model qua `ModelSelector.select` với danh sách model từ `registry` và cooldown của `engine.selector`.
4. **[Đã sửa - MS.R12 `58970c1`] Định dạng ô dự báo trùng lặp CLI/MCP (thiếu nhánh `modelSource: 'default'`) và nuốt lỗi `plan.forecast`.** (`plan-forecast.ts`, `cli/render.ts`, `cli/run.ts`, `mcp/formatters.ts`, `mcp/server.ts`)
   - Tách `forecastCells` dùng chung cho `renderPlanTable` và `formatPlanSummary`; CLI ghi `orchestra run: plan forecast unavailable: <message>` ra stderr và vẫn hỏi duyệt plan; MCP nối `Model forecast unavailable: <message>` vào cuối text `orchestra_get_plan` và bỏ `forecast` khỏi `structuredContent`.

Việc còn mở (ngoài phạm vi plan `MS.R9`–`MS.R12`):
- `engine.ts:205` gọi `registry.ensureHealth()` cho mọi agent và giữ health cũ của agent đã probe. Chấp nhận, vì health cũ bị xoá khi config đổi. Chỉ ghi lại.
- `integrator.ts:328`: agent `integrate_fix` có health `unknown` → `verify_failed` ngay. Nhánh không ghim cũng vậy, nên đây là lỗi có từ trước MS.R4.
- `[Đã sửa - Giai đoạn B (`1d812cd`)]` `implement-flow`: khi model mặc định lỗi và hết model khác, selector trả `null` và agent có thể chạy lại đúng model mặc định của nó. Đã ghi ở phần phát hiện phụ trong handover §5. Ngày 2026-11-11 người dùng quyết định sửa trong giai đoạn B (handover §5, lộ trình), không sửa trong plan này. Đã sửa bằng `ModelSelector.selectSwitchTarget` thống nhất qua cả 4 luồng điều phối (`1d812cd`).

---

## 6. Điểm hẹn với repo 9router-acp

Không có phụ thuộc code: plan MS kiểm thử hoàn toàn bằng mock-agent. Khi **cả** plan MS **và** plan bên 9router-acp xong, mới chạy thử chung. Bước này chạy với 9router thật, nên **chỉ làm khi người dùng cho phép**; hỏi trước nếu có tiêu hạn mức.

1. Bên 9router-acp: `npm run build`; `node dist/cli.js --check` phải thoát `0`.
2. Thêm agent `9router` vào `~/.orchestra/config.json` theo spec MS §3.1, có `modelTiers`.
3. Trên một bản sao của `e2e/fixtures/sample-repo` (giữ lại, không xoá), chạy `orchestra trust --repo <repo>`, rồi:

   ```bash
   orchestra run "<task nhỏ>" --repo <repo> --model plan=9router:<model hạng quality>
   ```

   Để chế độ `step`, duyệt plan bằng tay.
4. Kiểm tra:
   - Mỗi run trong DB có `model`, `model_requested` và `model_source` đúng.
   - Không có `run.model_changed` sinh ra từ việc đặt model.
   - Không có file `.claude/` trên nhánh `orchestra/*`.
   - `git status` của repo chính sạch.
   - `orchestra agents` hiện model, hạng và cooldown.
5. Ghi kết quả vào §5 của file này và §6 của handover bên 9router-acp.

### Kết quả chạy thử chung với 9router thật (2026-11-16)

Đã hoàn thành chạy thử chung trên sample repo `C:\Users\kuon\AppData\Local\Temp\orchestra-sample-UeHC8N\sample-repo` (repoHash `2aa60be8c56850ab`, task `01M7HMFC93PSGMV119AD11NGT0`):
1. **Kiểm tra 9router-acp:** `node dist/cli.js --check` thoát mã 0, tìm thấy 76 model từ router `https://ai.kuon.id.vn`.
2. **Cấu hình agent `9router`:** Thêm vào `~/.orchestra/config.json` với command `node C:\Users\kuon\code\9router-acp\dist\cli.js`, `modelTiers` gồm `ds/deepseek-v4-pro` (quality, deepseek), `ds/deepseek-v4.1-flash` (balanced, deepseek), `gcli/grok-4.6` (balanced, xai). `orchestra agents` nhận diện agent healthy.
3. **Thực thi task:** `orchestra run "Add clamp(val, min, max) function to src/math.js and unit tests in test/math.test.js" --model plan=9router:ds/deepseek-v4-pro --mode step --yes`:
   - Plan run ghim vào `9router:ds/deepseek-v4-pro` (`model_source: 'task'`), lập kế hoạch thành công (plan v1 approved).
   - Implement run của S1 do `9router` chạy với model `ds/deepseek-v4.1-flash` (`model_source: 'auto'`), tạo hàm `clamp` và thành công.
   - Các trường `model`, `model_requested`, `model_source` được lưu trữ đầy đủ, chính xác trên mọi run trong bảng `runs`.
   - Vòng review-fix **không hội tụ**:
     - Codex review S2 (do Claude làm) ra `request_changes` cả 3 vòng, Claude fix 2 lần.
     - Hết số vòng review, S2 chuyển sang `blocked`.
     - Sau đó S2 bị **skip thủ công**, với lý do "tests blocked on circular dependency". Chuỗi này không có trong code.
     - (Sửa sau review ngày 2026-11-16: bản trước ghi "hoạt động đầy đủ".)
   - Verify `node --test` trên nhánh tích hợp thoát `0` (`integration.result` `ok: true`), nhưng **chỉ với S1**.
   - Lần chạy này còn dùng Codex làm reviewer, và đã lấy `roles.planner: 9router` (script khi đó ghim `gcli/grok-4.6`, khác với model `ds/deepseek-v4-pro` thực tế đã chạy). Script `scripts/run-9router-real.mjs` đã được sửa cho khớp và bỏ Codex.
   - Như vậy phần 9router đạt: chọn model theo `task`/`auto`/`default` và ghi đủ các trường `model*`. Phần review-fix thì chưa đạt.
   - Kết thúc task với `keep_branch`, giữ lại đầy đủ 3 nhánh `orchestra/*`.
   - Kiểm tra an toàn: không có bất kỳ file rác `.claude/` nào trên các nhánh (kể cả `claude/settings.json`), `git status` của sample repo hoàn toàn sạch.

---

## 7. Chạy bằng subagent

Mỗi repo giao cho một subagent riêng. **Hai subagent chạy song song được** vì không dùng chung file nào. Không cho subagent bên này sửa repo bên kia.

**Repo này (Orchestra), plan MS.** Có hai cách:

- Dùng superpowers:subagent-driven-development trên `docs/superpowers/plans/2026-11-05-model-selection-9router.md`: mỗi task một subagent thực thi và một reviewer. Cách này khuyên dùng, vì các task phụ thuộc interface lẫn nhau, **phải chạy tuần tự** MS.1 → MS.11.
- Hoặc giao trọn plan cho một subagent general-purpose với prompt mẫu:

> Bạn làm việc trong repo `C:\Users\kuon\code\orchestra-ext`. Đọc:
> - `docs/handover-ms.md` (§3, §4);
> - spec `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md`;
> - plan `docs/superpowers/plans/2026-11-05-model-selection-9router.md`;
> - `docs/conventions.md`.
>
> Thực hiện tuần tự MS.1 → MS.11 theo plan: TDD, mỗi task một commit với tiền tố `MS.<n>: `, cập nhật bảng trạng thái ở §5. Tuân thủ Global Constraints của plan:
> - Không gọi agent thật hay mạng.
> - Không sửa `packages/web-ui`, `packages/vscode` hay repo `9router-acp`.
> - Không đọc config hoặc key của 9router-acp.
> - Không push.
>
> Mỗi task chỉ xong khi `pnpm typecheck`, `pnpm test` và `pnpm lint` pass. Lint đang đỏ sẵn do `.vscode-test`; sửa ở MS.11, còn trước đó chỉ chấp nhận đúng lỗi này. Dừng và báo lại nếu một bước của plan mâu thuẫn với code. Báo lại: commit của từng task, kết quả lệnh kiểm tra, và những chỗ phải tự quyết ngoài plan.

**Repo 9router-acp:** dùng prompt mẫu ở §8 của handover bên đó.

**Ngoài phạm vi của subagent:** chạy thử chung ở §6, mọi lần chạy agent thật, và việc làm lại G1 (§2.3). Những việc này cần người dùng cho phép và theo dõi.

---

## 8. Quy tắc và lệnh

Giữ nguyên `docs/conventions.md`:
- Commit theo task, tiền tố `MS.<n>: `, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Không push.
- TDD.
- Không test nào gọi agent thật hay mạng.
- **Không gọi agent thật khi chưa được người dùng cho phép.**

```bash
pnpm typecheck
pnpm lint            # hiện đỏ do .vscode-test (xem §1)
pnpm test            # toàn bộ, gồm e2e mock (~3 phút)
npx vitest run <đường dẫn test>
```

Truy vấn nhanh DB của một repo để kiểm bằng chứng (Node 24+, `node:sqlite`): mở `~/.orchestra/repos/<hash>/orchestra.db` với `readOnly: true`, rồi đọc các bảng `tasks`, `subtasks`, `runs`, `reviews`, `permission_requests`, `events`.
