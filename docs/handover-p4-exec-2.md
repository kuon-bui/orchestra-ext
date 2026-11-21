# Bàn giao: thực thi tiếp kế hoạch P4 từ Task 13 (Subagent-driven)

Viết ngày 2026-11-20, sau khi P4.1–P4.12 xong và đã qua review. File này nối tiếp `docs/handover-p4-exec.md`. Mọi quy tắc, điểm dừng, quyết định và bẫy môi trường ở file đó vẫn giữ nguyên. Ở đây chỉ ghi những gì mới.

## 1. Đọc gì, theo thứ tự

1. **File này.**
2. **`docs/handover-p4-exec.md`:** quy tắc (§6), điểm dừng phải hỏi người dùng (§4), quyết định đã chốt (§5), môi trường (§7).
3. **Spec** `docs/superpowers/specs/2026-11-20-p4-design.md`. Spec thắng kế hoạch khi hai bên mâu thuẫn.
4. **Kế hoạch** `docs/superpowers/plans/2026-11-20-p4-g4.md`, các task 13–16.
5. **Ledger** `.superpowers/sdd/2026-11-20-p4-g4/progress.md` (git bỏ qua thư mục này). Đây là bản ghi đầy đủ: mọi task, commit, ruling, góp ý nhỏ để dành. **Tin ledger và `git log` hơn trí nhớ.** Ledger ghi `Task N: complete` thì không làm lại task đó.

## 2. Trạng thái lúc bàn giao

- **Nhánh:** `feat/p4-g4`, chưa push, không có upstream. HEAD là `f3a7330 feat(P4.12): Continue dialog`, cộng thêm commit tài liệu chứa file này.
- **Xong và đã qua review:** P4.1 → P4.12, từ `406ca2b` đến `f3a7330`:

  | Task | Commit | Ghi chú |
  |---|---|---|
  | P4.1 giao thức | `406ca2b` | |
  | P4.2 `failed_from`, `TaskService.continueTask` | `846a7f0` | |
  | P4.3 danh sách file đổi khi `main_repo_modified` | `920ce43` | |
  | P4.4 `Engine.continueTask` và RPC `task.continue` | `b8125ab`, `2bcd56e` | 1 vòng sửa |
  | P4.5 `task.events` và `progress` | `facf9e9`, `0f837db` | 1 vòng sửa |
  | P4.6 thông báo dịch vụ của agy | `fbb8c1e` | |
  | P4.7 mode `default` cho run chỉ đọc của agy, kiểm sức khoẻ agy khi cần | `83c3ce4` | |
  | P4.8 MCP `continue` | `b16108b` | |
  | P4.9 store web-ui | `dcf3999` | |
  | P4.10 thẻ board | `7d24f2e`, `7892fb6` | 1 vòng sửa |
  | P4.11 màn chi tiết task | `fcdaf19`, `73d5822` | 1 vòng sửa |
  | P4.12 hộp thoại Chạy tiếp | `f3a7330` | |

- **Kiểm chứng gần nhất** (do implementer của P4.12 chạy): `pnpm run typecheck && pnpm run lint && pnpm test` thoát `0`, 122 file, **1957 pass, 3 skipped**. File hội thoại của agy: 28 trước, 28 sau.
- **Còn lại:**
  - P4.13: bộ chọn agent và model.
  - P4.14: checklist, evidence và driver G4 chạy bằng mock.
  - P4.15: tài liệu và review toàn nhánh.
  - P4.16: chạy G4 thật và push. **Cả hai phải hỏi người dùng trước.**

## 3. Cách làm tiếp

- **Skill:** `superpowers:subagent-driven-development`, với plan `docs/superpowers/plans/2026-11-20-p4-g4.md`.
  - Script `sdd-workspace` sẽ in ra workspace `.superpowers/sdd/2026-11-20-p4-g4/` (đã có sẵn).
  - Vì ledger đã có, đọc `references/resuming.md` của skill trước.
- **Trong workspace có sẵn, dùng lại được:**
  - `context.md`: global constraints, các ruling ràng buộc, ghi chú thực tế. Cập nhật nó khi có ruling mới ràng buộc task sau.
  - `implementer-contract.md` và `reviewer-contract.md`: hợp đồng chung. Lệnh giao việc chỉ cần trỏ tới brief, `context.md` và hợp đồng.
  - `task-13-brief.md` đã tách sẵn. Brief của task 14–16 tách bằng `scripts/task-brief`.
- **Model đã dùng và hợp:**
  - Implementer: sonnet cho đa số task; opus cho P4.2, P4.4 và P4.11.
  - Reviewer: opus cho task rủi ro (máy trạng thái, engine, UI lớn), sonnet cho các task còn lại.
  - Review lại sau vòng sửa: sonnet.
- **Ghi ledger:** mỗi lần giao việc, mỗi kết quả, mỗi vòng sửa và mỗi góp ý nhỏ để dành đều ghi một dòng.
- **Commit:** dòng trailer ghi đúng model đã viết commit đó (ruling R4), ví dụ `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## 4. Các ruling và thông tin mà task 13–16 cần biết

- **R1:** `stepOf` và `lastActivityOf(event, ts)` nằm ở `packages/protocol/src/progress.ts`. Web-ui import chúng qua subpath `@orchestra/protocol/progress`.
- **Web-ui không bao giờ import barrel `@orchestra/protocol` khi chạy.** Barrel kéo Ajv vào, mà chính sách CSP của webview chặn Ajv. `import type` thì được. Hàm chạy được thì lấy qua subpath, như `/errors` và `/progress`.
- **R5:** khi Chạy tiếp, nếu chỉ đổi `plannerAgent` mà không có `models.plan` mới, core bỏ pin `plan` cũ.
- **Core cũ trả `null`** (không phải lỗi -32601) cho method nó không có handler. Mã client phải coi cả hai trường hợp là "core cũ".
- **Thanh bên hẹp (~340px):**
  - con của grid/flex phải có `min-w-0`;
  - chữ có thể chứa đường dẫn dài dùng `[overflow-wrap:anywhere]`, không dùng `break-words`;
  - test kiểm các class đó, vì `renderToString` không đo được bố cục.
- **Task 13 thay ô `<select>` planner tạm** trong `components/ContinueDialog.tsx` bằng `AgentModelPicker`. Hộp thoại mở qua `tryContinue(store, id, options?)` trong `App.tsx`.
- **Engine đã nhận `plannerAgent`/`models`:**
  - `task.create` và `task.continue` dùng chung phép kiểm `resolveTaskPins`;
  - `agents.list` trả model kèm tier;
  - RPC `plan.forecast` đã có;
  - agy chưa được kiểm sức khoẻ thì hiện `unknown` ("health not checked yet").
- **Task 14:**
  - Kịch bản mock `continue` đã có ở `e2e/fixtures/write-scenarios.mjs`, sinh ra `e2e/fixtures/scenarios/continue/`. Implement của S2 ngủ 8 s.
  - Test e2e `e2e/core/continue-scenario.test.ts` là mẫu cho checklist G4 của mock home.
  - G4 mock home phải khai agy là chưa cài.

## 5. Test hay hỏng ngẫu nhiên trên Windows (không do P4)

Ba test dưới đây thỉnh thoảng hỏng khi chạy cả bộ, nhưng chạy riêng thì qua:
- `e2e/core` test 9 "budget exceeded → paused → resume": EPERM khi `rmSync` dọn thư mục tạm.
- `e2e/core` test 8 "core restart mid-task": test poll trong 5 s, nhạy với tải máy.
- `workspace-manager.test.ts` "commits, diffs and removes a worktree": **hỏng chắc chắn khi tên thư mục tạm ngẫu nhiên chứa "k1"**. Đây là lỗi thật của test, cần sửa cho tất định ở P4.15.

Gặp một trong ba test này hỏng thì chạy lại riêng test đó để xác nhận. Đừng coi đó là lỗi của task đang làm.

## 6. Việc cho P4.15 (review toàn nhánh)

- **Góp ý nhỏ để dành:** ledger có danh sách các dòng `minor (deferred)` của từng task. Đưa nguyên danh sách cho reviewer toàn nhánh phân loại xem cái nào phải sửa trước khi merge. Đáng chú ý:
  - M2.3: truy vấn N+1 khi suy `failedFrom` cho task cũ.
  - Task 5: `EventStore.since` có thể không dùng được chỉ mục `idx_events_task`, nên trang `task.events` đầu tiên có thể quét toàn bộ sự kiện.
  - Task 7: scheduler chạy các vòng kiểm sức khoẻ thừa khi agy không được cần.
  - Task 11: mỗi sự kiện dựng lại toàn bộ timeline và render lại mọi dòng, nên dùng `React.memo`.
  - Task 12: kết quả của task A có thể thay hộp thoại đang mở của task B.
- **Tài liệu cần sửa:**
  - `docs/spec.md:786` vẫn ghi `read_only: "plan"` cho agy.
  - `docs/decisions.md:253` cần thêm ghi chú "thay bằng P4.7".
- **Test cần sửa:** test "k1" ở §5.
