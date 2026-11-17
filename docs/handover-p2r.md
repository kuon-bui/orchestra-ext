# Bàn giao: tiếp tục P2 sau khi G1 đạt

Viết ngày 2026-11-17. Đây là **điểm bắt đầu cho người làm P2**, thay cho `docs/handover-p2.md`. File cũ có nhiều câu đã sai, ví dụ "G1 đã hoàn tất" từ ngày 3/11. Chỉ dùng file cũ để tra lịch sử commit P2.1/P2.2.

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1–§3, rồi làm theo §4.

> **Cập nhật 2026-11-17:** spec (`docs/superpowers/specs/2026-11-17-p2-g2-design.md`) và kế hoạch (`docs/superpowers/plans/2026-11-17-p2-g2.md`) đã được người dùng duyệt. Phiên thực thi bắt đầu từ `docs/handover-p2-exec.md`, theo cách Subagent-driven.

---

## 1. Trạng thái

- **Cổng G1: người dùng xác nhận đạt ngày 2026-11-17.** Đây là lần đầu G1 đạt thật.
  - Bằng chứng (`docs/handover-g1-d.md` §7): run CLI `c08c5b29c546cc85` và run Claude Code CLI + MCP `7183219b855432e0`. Cả hai đạt 9/9 tiêu chí của `scripts/g1/evidence.mjs`.
  - Agent dùng là Claude và 9router, không dùng Codex. Đây là quyết định của người dùng ngày 16/11, ghi trong `decisions.md`.
- **P2 được mở lại.** Trước đó P2 tạm dừng từ 2026-11-03 tới khi G1 đạt.
- **Nhánh:** `main`, chưa push. Working tree sạch.
- **Kiểm chứng gần nhất (2026-11-17):** `pnpm typecheck && pnpm lint && pnpm test` thoát `0`: 90 file test, 1382 pass, 3 skipped. Bộ test này có cả test mock của `packages/web-ui` và `packages/vscode`. Integration test trên VS Code thật (`test:integration`) không nằm trong lệnh này và chưa chạy lại kể từ 2026-11-04.
- **Phạm vi:** `roadmap.md` §HANDOVER chỉ giao tới G1. Người dùng vừa cho làm tiếp P2. Khi đạt G2 phải báo cáo bằng chứng rồi chờ xác nhận, giống G1, trước khi sang P3.

## 2. P2 đã có gì

Toàn bộ code P2 được viết từ 2026-11-02 tới 2026-11-04. Commit P2 cuối cùng là `8831738`.

| Phần | Đã có | Commit chính |
|---|---|---|
| `packages/web-ui` | `HostBridge` (VS Code, IntelliJ, mock), RPC client chạy trong trình duyệt, store Zustand đồng bộ theo `seq`, 7 màn hình, i18n vi/en, build tĩnh | `249c6eb`..`a7140e1` |
| `packages/vscode` | `CoreManager` (khởi chạy hoặc kết nối core qua `core.lock`), `BoardViewProvider` có CSP và nonce, diff ảo `orchestra-git:`, status bar, `connectChatHosts` có preview và file `.bak`, `@orchestra` participant có `/watch`, `McpServerDefinitionProvider` cho Copilot | `eff177e`..`9292f5f` |
| Test | Test unit trên mock `vscode`. 4 integration test bằng `@vscode/test-electron` trên VS Code 1.144.1 thật | `8831738` |
| Đóng gói | `pnpm run build:sea` (chỉ mới build `win-x64` trên máy dev), `pnpm run build:web`, `pnpm run build:vscode` | — |

Plan cũ: `docs/superpowers/plans/2026-11-02-p2-web-ui.md`, `docs/superpowers/plans/2026-11-02-p2-vscode-extension.md`.

## 3. Khoảng trống còn lại (đã kiểm ngày 2026-11-17)

Core đã đổi nhiều sau `8831738`: chọn model theo loại run (MS.*), `sessionModes`, chuẩn hoá lệnh cho allowlist, prompt review mới, sự kiện `run.model_changed`, RPC `plan.forecast`. P2 chưa theo kịp các thay đổi đó.

### 3.1. web-ui chưa gọi một số RPC

`packages/web-ui/src` chỉ gọi: `agents.list`, `diff.list`, `events.subscribe`, `permission.respond`, `plan.approve`, `plan.update`, `review.decide`, `task.cancel`, `task.create`, `task.get`, `task.list`, `task.pause`, `task.resume`.

Chưa gọi:

- **`subtask.retry`, `subtask.skip`, `subtask.reassign`, `run.cancel`: quan trọng nhất.**
  - Ở run G1 `5a4a99c9032e9f12`, S2 `failed` và task kẹt mãi ở `running`.
  - Không có các nút này, người dùng IDE không có lối ra nào ngoài huỷ cả task. G2 khó đạt nếu thiếu chúng.
- **`plan.forecast`:** màn Duyệt kế hoạch chưa cho xem agent, độ phức tạp, tier và model dự kiến của từng subtask. Để sang P4 (§3.2).
- **`transcript.get`:** Dòng hoạt động chưa mở được transcript của run.
- **`agents.check` và `config.get`:** màn Agent chưa kiểm sức khoẻ theo yêu cầu, chưa hiện model và `modelTiers`.

### 3.2. UI chưa có gì về chọn model

- Màn Tạo task chưa có `models`. Đây là cách ghim model theo loại run, MCP và CLI đều đã có (`--model kind=agent:model`).
- Dòng hoạt động chưa hiện `run.model_changed`, và chưa hiện `model`/`model_source` của từng run.
- **Người dùng quyết (2026-11-17): để sang P4.** P2 không làm UI chọn model. `plan.forecast` ở màn Duyệt kế hoạch cũng để sang P4.

### 3.3. Đóng gói và phát hành

- Chưa có script `vsce package --target …`. `packages/vscode/package.json` chỉ có `build`, `watch`, `test:integration`.
- SEA mới build cho `win-x64` trên máy dev. Roadmap đòi 5 nền tảng.
- **Publish lên Open VSX là hành động ra ngoài: phải hỏi người dùng trước.**

### 3.4. Kiểm chứng G2 chưa làm

Theo `roadmap.md` §4, G2 nghĩa là: task trọn vòng từ VS Code và từ Antigravity IDE, duyệt quyền và diff ngay trong IDE.

- Chưa ai thử extension trên Antigravity IDE thật.
- Câu trong `handover-p2.md` §3.3, "tự suy giảm an toàn trên Antigravity", chưa được kiểm thật.
- Chưa có checklist G2 tự động như `e2e/helpers/checklist.ts` của G1.

## 4. Việc tiếp theo (đề xuất thứ tự)

0. **Người dùng đã quyết (2026-11-17):**
   - UI chọn model để sang P4.
   - G2 chạy agent thật bằng Claude và 9router, giống G1, không dùng Codex.
   - Bước tiếp theo: brainstorm, viết spec và plan theo `docs/conventions.md`.
1. **Rà đồng bộ web-ui với protocol hiện tại.** So từng method và event trong `packages/protocol/src/rpc.ts` với `packages/web-ui/src`. Sửa các kiểu đã đổi sau `8831738`. Lệnh `git diff 8831738..HEAD -- packages/protocol` cho thấy 9 file đổi, khoảng 168 dòng thêm.
2. **Xử lý subtask hỏng trong UI** (§3.1): các nút Retry, Skip, Reassign trên subtask, Cancel trên run đang chạy. Viết test với mock bridge.
3. ~~UI chọn model~~: để sang P4 (bước 0). Trong P2, màn Agent vẫn nên hiện `agents.check`, vì đó là sức khoẻ agent, không phải chọn model.
4. **Đóng gói:** VSIX theo nền tảng, SEA các nền tảng còn lại (cần runner tương ứng, hoặc để CI ở P4 nếu người dùng đồng ý).
5. **Checklist G2:**
   - Viết theo kiểu `e2e/helpers/checklist.ts`, chấm bằng DB thật.
   - Thêm các mục chỉ IDE mới có: duyệt quyền qua `permission.respond` từ webview, mở diff `orchestra-git:`, `keep_branch` từ nút chính.
   - Dùng lại task có bẫy của G1 (`e2e/helpers/g1-task.ts`), vì nó đã chứng minh tạo được vòng sửa.
6. **Chạy G2 thật** bằng Claude và 9router (bước 0), trên VS Code rồi trên Antigravity. Người dùng đã đồng ý dùng hai agent này, nhưng **mỗi lần chạy vẫn phải báo trước và được cho phép**, vì tốn hạn mức. Báo bằng chứng rồi chờ xác nhận.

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
  - Mỗi task một commit, tiền tố là mã task (ví dụ `P2.5: …`).
  - Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Làm trên nhánh hiện tại, không push.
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
node packages/core/src/cli/main.ts agents          # sức khoẻ agent và danh sách model
node scripts/g1/evidence.mjs "<sample repo>"       # chấm G1, làm mẫu cho checklist G2
```
