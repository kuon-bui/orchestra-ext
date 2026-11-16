# Bàn giao: đường tới G1 thật (giai đoạn A–E)

> **Cập nhật 2026-11-16:** Giai đoạn A, B và C đã xong. **Giai đoạn D chưa đạt:** chưa lần chạy thật nào đủ tiêu chí G1 (xem §9, đã sửa lại theo dữ liệu thật trong DB). Người làm tiếp **bắt đầu từ `docs/handover-g1-d.md`**. File đó có trạng thái, cấu hình Claude + 9router, runbook D và nhật ký chạy. File này vẫn là nguồn chính cho lộ trình (§2), định nghĩa G1 (§6) và quy tắc (§7).
>
> **Người dùng quyết định ngày 2026-11-16:** G1 chạy với **Claude và 9router**, dùng nhiều model khác nhau của cả hai. Codex không dùng nữa, nên ở mọi chỗ trong file này, "Codex" của G1 được thay bằng 9router.

Viết ngày 2026-11-11. Tài liệu này thay `docs/handover-ms.md` làm **điểm bắt đầu cho người làm tiếp**. `handover-ms.md` vẫn giữ làm lịch sử: bằng chứng G1 (§2), hợp đồng với 9router-acp (§4), các bước chạy thử chung (§6), bảng commit MS (§5).

Người làm tiếp có thể là một phiên Claude, Copilot hay người. Đọc §1 và §2 trước, rồi tới mục của giai đoạn đang làm.

---

## 1. Trạng thái

- **Nhánh và HEAD:** `main`, sau `4801d88` (kèm bản vá review cuối nhánh). Working tree sạch.
  - Các commit Giai đoạn B: `f948d54`, `2b5c062` (B.1), `070e300` (B.2), `b7ef520` (B.3), `5559e68` (B.4), `1d812cd` (B.5), `4801d88` (B.6) và commit vá review `ReviewEngine` cuối nhánh.
- **Kiểm chứng sau Giai đoạn B:** `pnpm typecheck && pnpm lint && pnpm test` thoát `0`: 88 file test, 1360 pass, 3 skipped, mất khoảng 390 s.
- **Đã xong:**
  - Tính năng chọn model theo loại việc: MS.1–MS.11, `11fbd75`, MS.R1–R8.
  - Giai đoạn A: MS.R9–R12 (`6a56c58`..`58970c1`).
  - Giai đoạn B: B.1–B.6 (`f948d54`..`4801d88` + vá review cuối nhánh).
  - Phía repo 9router-acp: đủ 3 task cần cho Orchestra (`7c92c78` model mặc định chết vẫn khởi động, `c538379` lệnh `--check`, `a0dec31` timeout ngắn khi đã có cache).
- **G1 chưa đạt.** Bằng chứng ở `handover-ms.md` §2.
- **P2 (`packages/web-ui`, `packages/vscode`) vẫn tạm dừng** tới khi người dùng xác nhận G1.

## 2. Lộ trình (người dùng chốt ngày 2026-11-11)

| Giai đoạn | Nội dung | Cần người dùng cho phép? |
|---|---|---|
| **A** | MS.R9–R12: sửa các phát hiện của lượt review `11fbd75..9ee896d` | Không |
| **B** | Chặn Codex bỏ qua PermissionBroker; cho phép `npm test 2>&1`; sửa `implement-flow` chạy lại model mặc định vừa lỗi | Không |
| **C** | Viết lại script G1 | Không |
| **D** | Chạy thật: G1 qua CLI, lặp lại qua Claude Code + orchestra-mcp, chạy thử chung với 9router | **Có** |
| **E** | Người dùng xác nhận G1, sau đó mới mở lại P2 | Có |

Làm tuần tự. B phải xong trước **mọi** lần chạy agent thật.

---

## 3. Giai đoạn A: MS.R9–R12

**Plan:** `docs/superpowers/plans/2026-11-10-model-selection-review-fixes-2.md`. Plan có đủ "Quyết định đã chốt", Review Focus và từng bước TDD.

**Cách chạy:** dùng superpowers:subagent-driven-development, mỗi task một subagent thực thi và một subagent review. Chạy tuần tự R9 → R12. Commit thẳng trên `main`, tiền tố `MS.R<n>: `, không push.

Ngày 2026-11-11 plan đã được đối chiếu với code và sửa hai chỗ (trong plan có ghi chú "Sửa 2026-11-11"):
1. **R9:** khi so với các cặp đã thử, phải đổi `null` thành `cfg.model` ở **cả hai phía**. Nếu chỉ đổi phía lựa chọn thì sẽ có hồi quy: reviewer từng chạy với `null` (lúc `cfg.model` đang cooldown) mà lỗi `timed_out` sẽ bị chọn lại tới hết `MAX_REVIEWERS`.
2. **R12:** test CLI đặt ở `cli/run-review-flow.test.ts`, gọi `approvePlanFlow` với client giả. Không dùng `cli/run.test.ts`, vì file đó spawn CLI thật nên không chèn được `plan.forecast` lỗi.

Plan đã đúng ở các chỗ sau, không cần xem lại:
- R10: `resolvePins` và phần kiểm ở `task-service.ts:118`.
- R11: thứ tự chọn agent khớp `Scheduler.choose` (`scheduler.ts:355`). Đầu vào `select` khớp `implement-flow.ts:256`. `engine.selector` là public.

**Xong khi:** `pnpm typecheck && pnpm lint && pnpm test` pass, số test pass lớn hơn mốc ở §1, và bước 5 của R12 đã cập nhật `handover-ms.md` §5. Cập nhật thêm bảng §8 của file này.

---

## 4. Giai đoạn B: quyền của Codex, lệnh test, model mặc định

Chưa có spec hay plan. Bắt đầu bằng superpowers:brainstorming, sau đó viết spec trong `docs/superpowers/specs/` và plan trong `docs/superpowers/plans/`. **Người dùng duyệt spec rồi mới viết code.**

### 4.1. Codex bỏ qua PermissionBroker (`handover-ms.md` §2.2.1)

**Nguyên nhân (tìm ra ngày 2026-11-11):**
- codex-acp 2.5.0 (`@agentclientprotocol/codex-acp`) có 4 session mode, định nghĩa trong `dist/index.js` (class `AgentMode`, khoảng dòng 40419):

  | Mode | approvalPolicy | Ai duyệt | Sandbox |
  |---|---|---|---|
  | `read-only` | `on-request` | `user` (client ACP) | readOnly, không mạng |
  | `workspace-write` | `on-request` | `user` | workspaceWrite, không mạng |
  | `agent` (**mặc định**) | `on-request` | `auto_review` (Guardian của Codex) | workspaceWrite, không mạng |
  | `agent-full-access` | `never` | `user` | dangerFullAccess |

- Orchestra không đặt mode. Session vì thế chạy ở `agent`, và Guardian tự duyệt thay người dùng. Bảng `permission_requests` không có dòng nào của Codex là vì vậy.
- Mode được truyền vào **mỗi turn** (`runTurn({ approvalPolicy, approvalsReviewer, sandboxPolicy })`, khoảng dòng 42079). Đặt `approval_policy` qua `CODEX_CONFIG` sẽ bị mode ghi đè, nên không dùng được.
- Hai cách đặt mode: `session/set_mode` (`setSessionMode`) sau `session/new`, hoặc biến môi trường `INITIAL_AGENT_MODE`. README liệt kê thêm config option id `"mode"`.

**Câu hỏi cho spec:**
1. Ánh xạ từ `permissionModeOf(run)` của Orchestra: `read_only` → `read-only`, các mode khác → `workspace-write`. Không bao giờ dùng `agent` hay `agent-full-access`.
2. Dù ở `on-request`, Codex vẫn tự chạy những lệnh mà sandbox cho phép, không hỏi. `allowCommands`, `denyCommands` của Orchestra chỉ áp lên các lệnh Codex xin vượt sandbox. Cần quyết định chấp nhận giới hạn này (ghi vào `decisions.md`) hay tìm cách khác.
3. Reviewer `read-only` vẫn phải ghi được `ORCHESTRA_RESULT.json`. Kiểm tra đường đó: Codex xin quyền ghi → `guardFile` hoặc broker cho phép đúng file này.
4. Đặt mode xong thì kiểm lại `currentModeId`, giống cách MS.3 kiểm model bằng `currentValue`. Nếu sai thì coi agent là không sẵn sàng, không chạy tiếp.
5. Test bằng mock-agent: mock phải quảng bá `availableModes` và ghi lại `set_mode` nhận được.

**Chỗ cần sửa:** `packages/core/src/agents/acp/acp-session.ts` (`newSession` dòng 143, `loadSession` dòng 151, `applyModel` dòng 210 để tham khảo) và `acp-adapter.ts` (dòng 192, 217).

### 4.2. `npm test 2>&1` bị hỏi quyền (`handover-ms.md` §2.2.4)

- `allowCommands` mặc định là `['npm test', 'npm run *', 'git status', 'git diff *']` (`config/defaults.ts:44`).
- Broker chỉ tự cho phép lệnh **không có cú pháp shell** (`hasShellSyntax`, `policy/command-match.ts:77`). `2>&1` là cú pháp shell, nên lệnh rơi xuống bước hỏi. Chạy không TTY thì bị từ chối ngay; chạy qua MCP thì bị từ chối sau 120 s.
- **Cần quyết trong spec:** coi một số chuyển hướng chỉ đổi stream (`2>&1`, `>&2`) là an toàn rồi bỏ đi trước khi so allowlist, hay giữ nguyên chặt. Cấm chuyển hướng ra file (`> file`) thì giữ nguyên.

### 4.3. `implement-flow` chạy lại model mặc định vừa lỗi

Người dùng chọn sửa trong giai đoạn B.

- `ModelSelector.select`, bước 5 (`orchestrator/model-selector.ts:257`): khi `agent.model` bị exclude hoặc đang cooldown, hàm trả `{ model: null, source: 'default' }`.
- `implement-flow.ts:274` đổi kết quả đó thành `model: undefined`, nên không gọi `applyModel`. Agent chạy model mặc định của chính nó, thường cũng là model vừa lỗi.
- `failedModels` (`implement-flow.ts:101`, `:208`) không chặn được trường hợp này.
- Hướng cần chọn trong spec:
  - (a) Coi "hết model" là hết lượt chuyển model: run chịu lỗi theo `failure-policy` (§6.3 của spec MS).
  - (b) Chỉ trả `null` khi model mặc định chưa từng thử.

  Phải giữ hành vi của reviewer sau R9 nhất quán với hướng được chọn.

---

## 5. Giai đoạn C: viết lại script G1

Hai script `scripts/run-g1-real.mjs` và `scripts/test-g1-mcp.mjs` đều phải sửa theo `handover-ms.md` §2.3:
- **Bỏ việc copy `~/.codex/auth.json`** (dòng 14–16 của mỗi file). Đây là vi phạm quy tắc credential. Codex dùng đăng nhập sẵn có của người dùng.
- Chạy `orchestra trust --repo <repo>` trước khi chạy, để verify thực sự chạy (lần trước bị `untrusted_verify`).
- Chọn task có **≥2 subtask độc lập**, dùng `preferredAgent` để Claude và Codex cùng làm song song.
- Tiêu chí nghiệm thu đủ chặt để buộc có **≥1 vòng sửa** sau review.
- **Giữ** sample repo để kiểm `git status` sau khi chạy. Không xoá gì trong `finally`.
- Chờ task kết thúc, không đặt timeout cứng 180 s.
- Script chỉ được chạy ở giai đoạn D. Ở giai đoạn C chỉ kiểm cú pháp (`node --check`) và chạy thử với mock-agent nếu được.

---

## 6. Giai đoạn D: chạy thật (cần người dùng cho phép)

**Định nghĩa G1** (`docs/roadmap.md:145`): trên `e2e/fixtures/sample-repo`, `orchestra run "…"` đi trọn vòng:
1. Claude lập kế hoạch.
2. Claude và Codex làm song song ≥2 subtask.
3. Review chéo, có ≥1 vòng sửa.
4. Gộp.
5. Verify xanh.
6. `keep_branch`.

> Từ 2026-11-16, theo quyết định của người dùng, bước 2 là **Claude và 9router**, với nhiều model khác nhau của cả hai (xem `docs/decisions.md`).

Sau đó lặp lại cùng task đó từ Claude Code CLI qua `orchestra-mcp` (`claude mcp add orchestra -- …`, xem `docs/usage-mcp.md`). Repo chính không được đổi ngoài các nhánh `orchestra/*`.

**Quyền:**
- Người dùng đã cho phép chạy Claude thật cho G1 (2026-11-03).
- **Phải hỏi trước khi tiêu hạn mức Codex hoặc 9router.**

**Chạy thử chung với 9router:** làm theo `handover-ms.md` §6. Bên 9router-acp đã xong, nên `node dist/cli.js --check` phải thoát `0` trước khi bắt đầu.

**Bằng chứng cần báo cho người dùng:** các bảng `tasks`, `subtasks`, `runs`, `reviews`, `permission_requests` (phải có dòng của 9router, và không có câu hỏi nào `decided_by: timeout`), `events` (có `integration.result` với `ok: true`), cùng `git status` và `git branch` của sample repo. Cách đọc DB ở `handover-ms.md` §8.

---

## 7. Quy tắc

- `docs/conventions.md`: TDD, mỗi task một commit, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, không push.
- Không test nào gọi agent thật hay mạng. **Không chạy agent thật khi người dùng chưa cho phép.**
- Không đọc, copy hay lưu credential của agent: `~/.codex/auth.json`, config và API key của 9router-acp, `.env.spike`.
- Không sửa `packages/web-ui`, `packages/vscode`. Chỉ sửa repo `9router-acp` khi người dùng yêu cầu.
- Auto mode chặn `rm -rf` ngoài repo. Khi cần dọn dữ liệu Orchestra, chuyển thư mục vào `~/.orchestra/archive/` thay vì xoá.
- Dữ liệu cũ:
  - Lần chạy G1 qua MCP đã được chuyển sang `~/.orchestra/archive/g1-mcp-2026-11-04-1a683cfaa6601689`.
  - Lần chạy qua CLI vẫn nằm ở `~/.orchestra/repos/dfa9812dfbc49c23`.

```bash
pnpm typecheck
pnpm lint
pnpm test                       # toàn bộ, gồm e2e mock (~3–4 phút)
pnpm vitest run <đường dẫn test>
```

## 8. Trạng thái giai đoạn (người làm cập nhật)

| Giai đoạn | Trạng thái | Commit / ghi chú |
|---|---|---|
| A: MS.R9 | ✅ xong | `6a56c58` |
| A: MS.R10 | ✅ xong | `25f74d5` |
| A: MS.R11 | ✅ xong | `2d05276` |
| A: MS.R12 | ✅ xong | `58970c1` |
| B: spec | ✅ xong | `docs/superpowers/specs/2026-11-11-g1-phase-b-design.md` |
| B: plan và code | ✅ xong | `f948d54`, `2b5c062` (B.1), `070e300` (B.2), `b7ef520` (B.3), `5559e68` (B.4), `1d812cd` (B.5), `4801d88` (B.6) + vá review |
| C | ✅ xong | `ac4f6e6` (C.1), `ce8cff3` (C.2), `b334a46` (C.3), `c249f1b` (C.4), `3d30d2d` (C.5); bản sửa sau review ở `handover-g1-c.md` §6 |
| D | ❌ chưa đạt | 8 lần chạy thật ngày 2026-11-16, không lần nào đủ tiêu chí (§9). Chuyển sang Claude + 9router; chạy lại theo `handover-g1-c.md` §7 |
| E | chưa làm | Chờ D đạt, rồi người dùng xác nhận |

---

## 9. Kết quả chạy thật Giai đoạn D (2026-11-16): chưa đạt

> **Sửa sau review ngày 2026-11-16.** Bản trước của mục này ghi sai bằng chứng:
> - Các sample repo `orchestra-sample-Z1FzW2` và `orchestra-sample-xYfA8B` không tồn tại.
> - Các repo hash `75218ec7faa8e595` và `a2a7b880f20753c5` là DB ngày 2026-11-04. Mỗi DB chỉ có một task `run-once` của mock.
> - Hai task ID được ghi không có trong DB nào.
> - Bản đó cũng ghi D "✅ xong", dù chưa lần chạy nào có vòng sửa.
>
> Bảng dưới đây đọc trực tiếp từ `~/.orchestra/repos/<hash>/orchestra.db`, ở chế độ chỉ đọc. Giờ ghi theo UTC.

Mọi sample repo nằm ở `%TEMP%\orchestra-sample-<dir>\sample-repo`.

| Hash | Dir | Task | Kết quả |
|---|---|---|---|
| `52e09fe6fc026899` | `jSU34o` | `01M7H81T425Y1YY4MDABFKMQV8` (multiply/divide, Claude + Codex) | Bỏ dở, task vẫn `running`. Mỗi run implement và review của Codex chỉ kéo dài khoảng 4 s |
| `9820e4e7f3942b28` | `LVa652` | `01M7H9A76QQYTGYW2P1EWGGEY4` (multiply/divide) | Bỏ dở, task vẫn `running`. Run review S1 của Codex bị `cancelled` |
| `1162f5f794f62a27` | `YFXcUz` | `01M7HAQ797K4H2NH835W9EX68Z` (multiply/divide) | `completed`. Cả hai review `approve` ở vòng 0, **không có vòng sửa** |
| `3ae307d07988d9d3` | `k66jV6` | `01M7HBDJP010GC4AZW421K03K7` (multiply/divide) | `completed`. Implement chồng nhau khoảng 40 s. Cả hai review `approve`, **không có vòng sửa**. Số liệu này khớp với §9.1 cũ |
| `e442b44562059f7a` | `2sXzZg` | `01M7HHNS5D6RZPATKKVY3CGYYN` (multiply/divide) | `completed`. Implement chồng nhau khoảng 148 s. Cả hai review `approve`, **không có vòng sửa**. Có 3 câu hỏi `node --test` của Claude bị **hết giờ** (xem dưới). Số liệu này khớp với §9.2 cũ |
| `60ec7dd82a118a8f` | `WNnYej` | `01M7HJVGHGAFYJVK3PXDNQH7E2` (clamp, 9router) | Bỏ dở. Các model `ag/gemini-3.8-flash-*` báo `model_unavailable` |
| `2aa60be8c56850ab` | `UeHC8N` | `01M7HMFC93PSGMV119AD11NGT0` (clamp, chạy thử chung với 9router) | `completed`, nhưng S2 bị skip (xem dưới) |

**Lần chạy thử chung với 9router (`2aa60be8c56850ab`):**
- Plan do 9router lập, model `ds/deepseek-v4-pro` (`task`).
- S1: 9router implement với model `ds/deepseek-v4.1-flash` (`auto`). Claude (`opus`) review, kết quả `approve`.
- S2: Claude implement (`fable`), Codex (`gpt-6-luna`) review.
  - Cả 3 vòng review đều `request_changes`. Claude đã fix 2 lần.
  - Hết số vòng review, S2 chuyển sang `blocked`.
  - Sau đó S2 bị chuyển **thủ công** sang `skipped`, với lý do "tests blocked on circular dependency". Chuỗi này không có trong code.
- Verify chỉ xanh với S1. Lần chạy này cũng có dùng Codex.

**Lỗi tìm ra khi đọc DB:**
- **Khối `permissions` của config repo không có tác dụng.** Config repo chỉ được phép siết chặt hơn (`config/tighten.ts`), nên `defaultMode: allow_listed` và `allowCommands: node *, npm *, git *` đều bị bỏ.
  - Kết quả: run chạy ở mode `ask` với allowlist rỗng.
  - `node --test` của implementer phải hỏi người dùng. Không ai trả lời, nên mỗi lần chờ 120 s rồi bị từ chối.
  - Đã sửa trong `e2e/helpers/g1-task.ts`, xem `handover-g1-c.md` §6.
- Không lần multiply/divide nào có `request_changes`: reviewer đều chấm `approve` ngay vòng đầu.
- Bước lặp lại qua Claude Code CLI (`claude mcp add`) chưa làm. Mới chạy bản smoke dùng MCP SDK.

Kiểm lại bất kỳ lần nào bằng `node scripts/g1/evidence.mjs "<sample repo>" [--agents claude,codex]`.

