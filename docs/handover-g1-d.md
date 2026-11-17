# Bàn giao: chạy lại Giai đoạn D với Claude và 9router

Viết ngày 2026-11-16. Đây là **điểm bắt đầu cho người làm tiếp**, thay cho `docs/handover-g1-c.md`.

Hai file cũ vẫn là nguồn tham chiếu:
- `docs/handover-g1.md`: lộ trình A–E (§2), định nghĩa G1 (§6), quy tắc (§7), bằng chứng D đã sửa (§9).
- `docs/handover-g1-c.md`: các phát hiện khi viết script ở Giai đoạn C (§3) và danh sách bản sửa sau review (§6).

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1–§3 trước, rồi làm theo §5.

---

## 1. Trạng thái

- **Nhánh và HEAD:** nhánh `main`, chưa push. Xem `git log`: các commit mới nhất mang tiền tố `G1.D-trap.*` và `G1.D-models`.
  - Working tree chỉ có `orchestra-ext.code-workspace` chưa track. File này của người dùng, không động vào.
- **Kiểm chứng gần nhất (2026-11-16, sau `G1.D-trap.2`):** `pnpm typecheck && pnpm lint && pnpm test` thoát `0`: 90 file test, 1380 pass, 3 skipped.
- **Đã xong:**
  - Giai đoạn A, B và C.
  - Bản sửa sau review:
    - `ddf7ec0`: config và checklist.
    - `ae4f5ab`: sửa bằng chứng trong tài liệu.
  - Task G1 mới có bẫy thật (`G1.D-trap.1`, `G1.D-trap.2`), xem §3.1. Task mới chưa được chạy thật lần nào.
- **G1: người dùng xác nhận ĐẠT ngày 2026-11-17 (giai đoạn E xong).** P2 tiếp tục từ `docs/handover-p2r.md`. Cả hai đường đều đạt 9/9. Ngày 17/11 với task có bẫy: qua CLI ở run `c08c5b29c546cc85`, qua Claude Code CLI + MCP ở run `7183219b855432e0` (xem §7). Trước đó, ngày 16/11 có 8 lần chạy thật, không lần nào đủ tiêu chí (`handover-g1.md` §9).
- **P2 (`packages/web-ui`, `packages/vscode`) vẫn tạm dừng**, tới khi người dùng xác nhận G1.
- **Việc kế tiếp:** chạy G1 thật với cấu hình mới (§5). **Phải được người dùng đồng ý trước khi tiêu hạn mức** (§4).

## 2. Người dùng đã quyết (2026-11-16)

1. **G1 chạy với Claude và 9router, dùng nhiều model khác nhau của cả hai. Không dùng Codex.**
   - Mục 2 của định nghĩa G1 (`roadmap.md:145`) ghi "Claude và Codex làm song song", nay hiểu là Claude và 9router.
   - Quyết định này đã ghi trong `decisions.md`.
2. Nếu sau này cần chạy Codex thật, phải hỏi lại người dùng. Ngày 16/11, Codex đã bị dùng dù người dùng từ chối từ trước, và việc này đã được báo cho người dùng.
3. Model của Codex, nếu có dùng lại: giữ model trong `~/.codex/config.toml`, không tạo `CODEX_HOME` tạm.

## 3. Những gì đang có

### 3.1. Task và config: `e2e/helpers/g1-task.ts`

`scripts/g1/task.mjs` export lại từ file này và thêm `prepareSampleRepo()`.

- **Task:** gồm 2 subtask độc lập, có bẫy thật để agent sai và review bắt được lỗi (tiêu chí 3). Thiết kế ở `docs/superpowers/specs/2026-11-16-g1-task-trap-design.md`.
  - S1 (`preferredAgent: claude`): `compareVersions(a, b)` theo SemVer 2.0.0, file `src/compare-versions.js` và `test/compare-versions.test.js`. Bẫy nằm ở ngữ pháp phiên bản hợp lệ và ở thứ tự pre-release.
  - S2 (`preferredAgent: 9router`, `preferredModel: gcli/grok-4.5`, người dùng chọn ngày 17/11. Model này có trong danh sách của router nhưng không có trong `modelTiers`. Trước đó S2 dùng `deepseek-web/deepseek-v4-pro-think-search`, nhưng model này không gọi công cụ nên S2 hỏng, xem §7): `allocate(totalCents, ratios)` theo phương pháp phần dư lớn nhất, file `src/allocate.js` và `test/allocate.test.js`. Bẫy nằm ở tổng âm, ở các phần dư bằng nhau và ở việc tổng phải khớp đúng.
  - Sample repo có `docs/CONVENTIONS.md` gồm 8 quy ước (`G1_CONVENTIONS`), do `prepareSampleRepo()` ghi ra và commit. Mô tả task chỉ trỏ tới file này, và dặn planner không chép các quy ước vào plan.
  - Planner được dặn viết tiêu chí nghiệm thu bằng lời chung, không thêm ví dụ đầu vào hay kết quả cụ thể. Câu này được thêm ngày 17/11, sau khi ở run `5a4a99c9032e9f12` planner opus tự chép các giá trị bẫy vào plan.
  - Mô tả chỉ nêu quy tắc, **không nêu giá trị bẫy**. Nếu nêu, agent sẽ tự viết test cho các giá trị đó và tự sửa trước khi tới review. `e2e/core/g1-task.test.ts` kiểm điều này.
  - Task cũ (multiply/divide) bị thay vì sau 5 lần chạy, review đều `approve` ở vòng 0. Lý do là code agent viết ra đúng thật.
- **Model ghim** (`TASK_MODELS`):
  - `plan=claude:opus`.
  - `integrate_fix=claude:sonnet`.
  - CLI truyền bằng `--model`, MCP truyền bằng tham số `models`.
- **Model không ghim:** implement và review không ghim được theo agent, vì ghim kèm agent sẽ dồn mọi subtask của loại đó về một agent.
  - Claude dùng model mặc định. Lần trước là `fable` cho implement và `opus` cho review.
  - 9router chọn model theo `modelTiers` trong `~/.orchestra/config.json`. Từ 2026-11-17, người dùng cấu hình:
    - `ag/gemini-3.8-flash-high` (quality, provider `antigravity`): là model mặc định.
    - `modelByKind.plan` là `gcli/grok-4.7`, đọc lúc 07:57 ngày 17/11. Model này không có trong `modelTiers` (ở đó chỉ có `gcli/grok-4.6`), nhưng router có cung cấp nó: `orchestra agents` ngày 17/11 liệt kê `gcli/grok-4.7` ở tier quality. G1 và các script không bị ảnh hưởng, vì đều ghim plan bằng `--model`.
    - `gcli/grok-4.6` (quality, `xai`).
    - `deepseek-web/deepseek-v4-pro-think-search` (fast, `deepseek-web`).
    - Các model `ds/deepseek-v4-pro` và `ds/deepseek-v4.1-flash` không còn trong config.
- **Config repo:**
  - `roles`: planner `claude`; implementers và reviewers `claude`, `9router`.
  - `orchestration`: `auto`, `maxParallelRuns: 2`, `maxReviewRounds: 2`, `maxIntegrationFixes: 1`, `requireDifferentReviewer: true`.
  - `verify: ['node --test']`.
  - `permissions: { network: 'deny' }`.
  - `keepBranches: true`.
- **Vì sao config không có `allowCommands` và `defaultMode`:** config repo chỉ được siết chặt hơn (`config/tighten.ts`). Hai khoá này sẽ bị bỏ, kèm cảnh báo.
  - Run chạy ở mode mặc định `ask`. Allowlist mặc định có `npm test`, `npm run *`, `git status`, `git diff *` (`config/defaults.ts:49`).
  - Test `e2e/core/evidence.test.ts` › "G1 task config" kiểm rằng config này không sinh cảnh báo quyền.

### 3.2. Script

| Script | Việc |
|---|---|
| `scripts/run-g1-real.mjs` | G1 qua CLI: `orchestra run … --mode auto --model … --yes`. Chờ xong, in đường dẫn repo, repo hash và lệnh xem bằng chứng. Không dọn dẹp gì |
| `scripts/test-g1-mcp.mjs` | Smoke cho đường MCP, dùng MCP SDK qua stdio. Cùng task và cùng model. Poll tới khi xong, chọn `keep_branch`, ngưỡng an toàn 60 phút. **Không thay** bước Claude Code CLI |
| `scripts/run-9router-real.mjs` | Chạy thử chung với 9router (`handover-ms.md` §6): 9router lập plan (`ag/gemini-3.8-flash-high`), Claude là agent còn lại. Task clamp, mode `step` |
| `scripts/g1/evidence.mjs <repo> [--task <id>] [--planner <id>] [--agents a,b]` | In checklist 9 tiêu chí, thoát `0` khi đạt hết. Mở DB ở chế độ chỉ đọc. Mặc định: task mới nhất, planner `claude`, cặp `claude,9router` |

`orchestra run --yes` tự duyệt plan và tự chọn quyết định cuối `keep_branch`. Nó **không** trả lời câu hỏi quyền: một câu hỏi `ask` không ai trả lời sẽ hết giờ sau 120 s rồi bị từ chối.

### 3.3. Checklist G1: `e2e/helpers/checklist.ts`

Chỉ xét **một task**.

1. Plan được duyệt do `claude` lập.
2. Có run implement của `claude` và `9router` chạy chồng thời gian.
3. Có review `request_changes`, sau đó là run `fix` **cùng subtask**, bắt đầu **sau** review.
4. Có `integration.result` với `ok: true`.
5. Verify xanh, và **không subtask nào bị `skipped`**.
6. Có sự kiện `task.state_changed` → `completed` với lý do `keep_branch`.
7. Có `permission_requests` của `9router`, và **không câu hỏi nào `decided_by: timeout`**.
8. `git status --porcelain` của repo chính rỗng.
9. Có các nhánh `orchestra/<taskId>*`.

---

## 4. Trước khi chạy: hỏi người dùng

- **Hạn mức:** mỗi lần chạy G1 tốn hạn mức Claude và 9router, mất khoảng 10–15 phút.
  - Người dùng đã cho phép chạy Claude thật cho G1 (2026-11-03).
  - Phải báo trước khi tiêu hạn mức 9router. Ngày 16/11, người dùng đã chọn dùng 9router nhưng **chưa nói rõ được chạy bao nhiêu lần**. Hỏi lại trước khi chạy.
- **Không ép được vòng sửa.** Nếu reviewer `approve` ngay vòng 0, lần đó không tính. Ghi lại rồi hỏi người dùng trước khi chạy lại.
  - Không giả lập vòng sửa.
  - Không sửa DB.
  - Không skip subtask bằng tay để task xong.
- **Câu hỏi nên đặt cho người dùng:**
  - ~~Có muốn thêm allowlist vào `~/.orchestra/config.json` không?~~ **Đã xong (2026-11-17):** người dùng đã thêm `"permissions": { "allowCommands": ["npm test", "npm run *", "git status", "git diff *", "node --test", "node --test *"] }`.
  - Nếu có, agent chạy `node --test` sẽ không còn chờ 120 s rồi bị từ chối, và tiêu chí 7 dễ đạt hơn.
  - Đây là config của người dùng: **không tự sửa**.

## 5. Runbook D

1. `pnpm test` phải xanh.
2. `cd C:\Users\kuon\code\9router-acp && node dist/cli.js --check` phải thoát `0`. Chỉ đọc kết quả, không đọc config hay API key của 9router-acp.
3. `node packages/core/src/cli/main.ts agents` phải cho thấy `claude` và `9router` đều `ready=true`, và các model trong `modelTiers` có mặt.
4. **G1 qua CLI:** `node scripts/run-g1-real.mjs`. Chờ tới khi kết thúc. Script in đường dẫn sample repo.
5. `node scripts/g1/evidence.mjs "<sample repo>"`.
   - Đạt hết 9 tiêu chí thì sang bước 6.
   - Còn ❌ thì ghi nguyên nhân vào §7 (task ID, hash, tiêu chí nào fail và vì sao), rồi hỏi người dùng.
6. **Lặp lại cùng task qua Claude Code CLI:**
   - Chuẩn bị một sample repo mới:

     ```bash
     node -e "import('./scripts/g1/task.mjs').then(m => console.log(m.prepareSampleRepo().path))"
     ```

   - Thêm server (`docs/usage-mcp.md` §2.1):

     ```bash
     claude mcp add orchestra -- node C:/Users/kuon/code/orchestra-ext/packages/core/src/cli/main.ts mcp --repo <sample repo>
     ```

   - Trong Claude Code, gọi `orchestra_create_task` với đúng `TASK_TITLE` và `TASK_DESCRIPTION`, `mode: auto`, cùng `models` bằng `TASK_MODELS`. Chờ xong, rồi `orchestra_decide` với `keep_branch`.
   - Chạy `evidence.mjs` cho repo đó.
   - Có thể chạy `node scripts/test-g1-mcp.mjs` trước để kiểm đường MCP. Lần chạy này cũng tốn hạn mức.
7. (Tuỳ chọn) Chạy thử chung với 9router: `node scripts/run-9router-real.mjs`, rồi chấm bằng `evidence.mjs "<repo>" --planner 9router --agents 9router,claude`.
8. Báo cho người dùng các bảng `tasks`, `subtasks`, `runs` (gồm `model`, `model_source`), `reviews`, `permission_requests` và `events`, cùng `git status` và `git branch` (`handover-g1.md` §6).
   - **Không tự tuyên bố G1 đạt.** Giai đoạn E là việc của người dùng.

**Đọc DB nhanh**, ở chế độ chỉ đọc, giống cách đã làm khi review:

```js
// node -e "…": mở ~/.orchestra/repos/<hash>/orchestra.db
new (require('node:sqlite').DatabaseSync)(dbPath, { readOnly: true })
```

Để tìm repo hash của một sample repo, chạy `repoHash(path)` từ `packages/core/src/util/paths.ts`. Script cũng in sẵn hash.

## 6. Rủi ro đã biết

- **Lệnh ngoài allowlist vẫn có thể bị hỏi.** Prompt implement và fix bảo agent chạy lệnh trần, từng lệnh một; task bảo dùng `npm test`. Agent vẫn có thể thử `node --test …` hoặc lệnh có pipe.
  - Ở mode `ask`, các lệnh đó sẽ chờ 120 s rồi bị từ chối, và tiêu chí 7 fail.
  - Người dùng đã thêm `node --test` và `node --test *` vào allowlist (§4). Lệnh có pipe hoặc lệnh ghép vẫn có thể bị hỏi.
- **Model 9router có thể không dùng được.**
  - Các lần trước (trước 2026-11-17), `ag/gemini-3.8-flash-*` báo `model_unavailable`. Giờ người dùng đặt nó làm model mặc định, nhưng chưa có lần chạy G1 nào xác nhận nó dùng được.
  - `gcli/grok-4.6` đã chạy thật ngày 16/11 (implement và review).
  - `deepseek-web/deepseek-v4-pro-think-search` chưa từng chạy thật.
  - Khi model lỗi, selector sẽ chuyển sang model khác (MS.7, B.5). Nếu hết model, run fail theo `failure-policy`.
- **Vẫn có thể không có vòng sửa.** Với task cũ, review `approve` ở vòng 0 là đúng, vì code đúng thật. Task mới có bẫy, nhưng model mạnh vẫn có thể làm đúng ngay, ví dụ khi chép regex chính thức của SemVer. Khi đó ghi vào §7 rồi hỏi người dùng (§4).
- **Reviewer không chạy được test.** Ở chế độ `read_only`, policy từ chối `npm test` và `node -e`, nên reviewer chỉ bắt lỗi bằng cách đọc code và lập luận.
- **Review của 9router dùng model `auto`.** Model được chọn theo complexity của subtask, nên có thể là một trong hai model quality (`ag/gemini-3.8-flash-high`, `gcli/grok-4.6`) hoặc model fast `deepseek-web/deepseek-v4-pro-think-search`.
- **Các lần bỏ dở** vẫn ở trạng thái `running` trong DB riêng của chúng: `52e09fe6fc026899`, `9820e4e7f3942b28`, `60ec7dd82a118a8f`. Chúng không ảnh hưởng lần chạy mới, vì mỗi sample repo có hash riêng.
  - Nếu cần dọn, **chuyển** thư mục vào `~/.orchestra/archive/`, không xoá.

## 7. Nhật ký chạy D (người làm cập nhật)

| Ngày | Đường | Hash / sample repo | Task | Model thực tế | Kết quả `evidence.mjs` | Ghi chú |
|---|---|---|---|---|---|---|
| 2026-11-16 | CLI (`run-g1-real.mjs --9router`) | `4b40723b0ea002e4` / `%TEMP%\orchestra-sample-MwATsE\sample-repo` | `01M7HV6VAK7MRFMXPJAH40TD4Q` | Plan: `ds/deepseek-v4-pro`, S1: `gcli/grok-4.6`, S2: `ds/deepseek-v4.1-flash`, Rev S1: `ds/deepseek-v4.1-flash`, Rev S2: `gcli/grok-4.6` | **Checklist mặc định: 6/9 (❌ 1, 2, 3).** Chấm với `--planner 9router --agents 9router,9router`: 8/9 (❌ 3) | **Không tính là G1**, vì không có Claude (chỉ là smoke test với 9router). ❌1: plan do `9router` lập. ❌2: không có run implement nào của `claude`. ❌3: cả hai review đều `approve` ở vòng 0, không có run `fix`. Đọc code trên nhánh tích hợp thì thấy đạt thật mọi tiêu chí nghiệm thu, nên việc approve là đúng, không phải reviewer duyệt dễ. Implement S1 và S2 chạy chồng nhau khoảng 28 s. Có 12 câu hỏi quyền, 0 hết giờ. 8 câu được policy cho phép, đều là ghi file và `npm test` của implement. 4 câu bị từ chối: 1 lệnh ghép nhiều lệnh của plan và 3 lệnh của review (`npm test`, `node -e`). Vì vậy reviewer không chạy test. Hash `724400fa9d3c48d5` (16:24) là một lần bỏ dở, DB rỗng. |
| 2026-11-17 | CLI (`run-g1-real.mjs`), task mới có bẫy | `5a4a99c9032e9f12` / `%TEMP%\orchestra-sample-r976vT\sample-repo` | `01M7KHREMXZ9FBPPXRTD9QBAAH` | Plan: claude `opus`. S1: claude `opus`. S2: 9router `deepseek-web/deepseek-v4-pro-think-search` (2 lần). Review S1: 9router `ds/deepseek-v4.1-flash` (auto) | **5/9 (❌ 3, 4, 5, 6)**. Người dùng cho **dừng** run | Task kẹt ở `running`: S2 `failed` do `invalid_report`. Cả 2 lần, `deepseek-web` chỉ trả câu "I'll start by reading the task file." rồi `end_turn`, không gọi công cụ nào, nên có lẽ model này không dùng được làm agent. `--yes` không xử lý subtask hỏng, nên script chờ mãi. S1 `approve` ở vòng 0: **planner opus tự chép các giá trị bẫy vào tiêu chí nghiệm thu** (`'1.0.0-0a'`, `1.0.0+001`, tiền tố `v`, khoảng trắng), nên implement làm đúng. Review của 9router chọn `ds/deepseek-v4.1-flash`, dù model này không còn trong `modelTiers`, vì selector ưu tiên danh sách router báo về. Policy từ chối 2 lệnh `cd … && npm test` của reviewer. Có 6 câu hỏi quyền, 0 hết giờ. S1 và S2 chạy chồng nhau khoảng 41 s. |
| 2026-11-17 | CLI (`run-g1-real.mjs`), task có bẫy + cấm planner nêu ví dụ | `c08c5b29c546cc85` / `%TEMP%\orchestra-sample-rtpwaB\sample-repo` | `01M7KJV7TR1RVEAA8RBYGV3WNH` | Plan: claude `opus`. S1: claude `opus`. S2: 9router `auto`. Run đầu chọn `ag/gemini-3.8-flash-high`, bị `model_unavailable`, chuyển sang `gcli/grok-4.6`. Review S1: 9router `ds/deepseek-v4.1-flash` (auto). Review S2: claude `opus` (2 vòng). Fix S2: 9router `gcli/grok-4.6` | **9/9 đạt** (`evidence.mjs` thoát 0) | Review S2 vòng 0 `request_changes`, vì thiếu test cho trường hợp hoà mà tính bằng số thực thông thường sẽ sai (code vẫn đúng). Fix sửa `test/allocate.test.js`, vòng 1 `approve`. S1 `approve` ở vòng 0. Planner bỏ trống `preferredModel` của S2, vì `gcli/grok-4.5` không có trong danh sách "Available models": danh sách này lấy từ `modelTiers`, và `grok-4.5` không có ở đó. Planner đã nói rõ điều này trong câu trả lời. Có 17 câu hỏi quyền (9router 8 câu), 0 hết giờ. Policy từ chối 3 lệnh của reviewer (`cd … && npm test`, `npm test 2>&1 | …`), nên reviewer không chạy test. Implement S1 và S2 chạy chồng nhau khoảng 18 s. Có `budget.warning`: đã dùng 84% hạn mức $5. Đây là lần chạy qua CLI. Chưa lặp lại qua Claude Code CLI (§5 bước 6), và người dùng chưa xác nhận G1 (giai đoạn E). |
| 2026-11-17 | **Claude Code CLI + MCP** (§5 bước 6). Phiên điều khiển: `claude -p` 2.1.326, model `sonnet`, `--mcp-config` tạm, `--strict-mcp-config` | `7183219b855432e0` / `%TEMP%\orchestra-sample-HPibks\sample-repo` | `01M7KKX86NPJMVH6V71T8QJNMK` | Plan: claude `opus` (pin qua `models`). S1: claude `opus`. S2: 9router `ds/deepseek-v4.1-flash` (auto). Review S1: 9router `ds/deepseek-v4.1-flash`. Review S2: claude `opus` (2 vòng). Fix S2: 9router `ds/deepseek-v4.1-flash` | **9/9 đạt** (`evidence.mjs` thoát 0) | Review S2 vòng 0 `request_changes` vì **lỗi code thật**: `ratios` có lỗ (`[1, , 1]`) lọt qua kiểm tra (`every` bỏ qua lỗ), rồi ném RangeError gốc của `BigInt(NaN)` thay vì `TypeError`. Fix thay cách kiểm tra và thêm test, vòng 1 `approve`. S1 `approve` ở vòng 0. Ở mode `auto`, plan tự được duyệt, nên phiên điều khiển không phải gọi `orchestra_approve_plan`. Phiên này gọi: `create_task` 1 lần, `get_status` 8 lần, `get_result` 1 lần, `decide keep_branch` 1 lần. Nó cũng dùng `Grep` 2 lần, chỉ để đọc. Planner lại bỏ trống `preferredModel` của S2 (`gcli/grok-4.5` không có trong `modelTiers`). Có 18 câu hỏi quyền (9router 12 câu), 0 hết giờ. Policy từ chối 3 lệnh test của reviewer. Implement S1 và S2 chạy chồng nhau khoảng 55 s. `git status` sạch. Phiên điều khiển tốn khoảng $0,66. |

Các lần chạy cũ (Claude + Codex, trước khi chuyển sang 9router) nằm ở `handover-g1.md` §9.

## 8. Quy tắc

- `docs/conventions.md`: TDD, mỗi task một commit, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, không push.
- Không test nào được gọi agent thật hay mạng. Không chạy agent thật khi người dùng chưa cho phép.
- Không đọc, copy hay lưu credential: `~/.codex/auth.json`, config và API key của 9router-acp, `.env.spike`. `~/.orchestra/config.json` chỉ được đọc phần `agents`, `modelTiers` và `permissions`; không sửa khi người dùng chưa đồng ý.
- Không sửa `packages/web-ui`, `packages/vscode`. Chỉ sửa repo `9router-acp` khi người dùng yêu cầu.
- Bằng chứng phải lấy từ DB và git thật. Ghi đúng hash, thư mục và task ID, rồi kiểm lại bằng `evidence.mjs` trước khi ghi vào tài liệu.
