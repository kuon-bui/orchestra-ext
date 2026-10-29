# Bàn giao P1 (bổ sung): Chốt tiến độ P1.8–P1.13, Đánh giá bảo mật & Kế hoạch Hardening (P1.R)

Tài liệu này bổ sung và cập nhật cho `docs/handover-p1.md` (vốn dừng lại ở Task 18) và `docs/handover.md` (kết thúc P0). Tài liệu ghi nhận toàn bộ hiện trạng tại HEAD `6576f5f`, kết quả rà soát độc lập sau khi Task 19–23 được triển khai, cùng kế hoạch làm cứng hệ thống (P1.R) trước khi bước vào Task 24 (Codex/ACP) và cổng G1.

---

## 1. Trạng thái hiện tại

- **HEAD commit:** `6576f5f` (`P1.13: emit review-rN fixtures from scenario generator`), working tree hoàn toàn sạch.
- **Tiến độ mã nguồn:** Các Task từ 11 đến 23 (P1.1 → P1.13) đã được commit vào nhánh chính.
- **Kết quả kiểm thử tự động tại HEAD:**
  - `pnpm typecheck` ✅ (không có lỗi TypeScript trên toàn bộ các package).
  - `pnpm lint` ✅ (không có cảnh báo/lỗi ESLint).
  - `pnpm test` ✅: **67 test files, 967 passed, 3 skipped, tổng thời gian ~215s**.
- **Đánh giá quy trình:**
  - Theo lịch sử git, các Task từ 18 đến 23 được sinh và sửa bởi Copilot tập trung trong ngày 28/10.
  - Sổ theo dõi SDD (`.superpowers/sdd/plan/progress.md`) dừng lại ở trạng thái điều phối sửa Task 23 vòng 1 (`Task 23: fix round 1/5 dispatched`). Mã nguồn sửa đã commit tại `6576f5f` nhưng **chưa qua vòng re-review độc lập**.
  - Các vòng review cho Task 19–22 diễn ra nhanh và mỏng, dẫn đến việc nhiều lỗ hổng bảo mật và khiếm khuyết luồng chạy lọt vào codebase.

### Bảng tổng hợp các Task P1 (Task 11 – Task 23)

| Task | Tên nội dung | Commits chính | Trạng thái Review |
| :--- | :--- | :--- | :--- |
| **11** | Config: nạp, siết quyền, trust, watcher | `8d483b0`, `b17a7e6` | Sạch sau 1 vòng sửa |
| **12** | TaskService + máy trạng thái, migration 002 | `ed36954` | Sạch |
| **13** | ContextBuilder, prompt, trích kết quả | `9c9932f`, `1382ba6`, `7fe8b66` | Sạch sau 2 vòng sửa |
| **14** | Planner, plan-validate, migration 003 | `8328e53`, `0c66cbf` | Sạch sau 1 vòng sửa |
| **15** | AgentRegistry theo config + Scheduler | `f1f57e1`, `05e489a` | Sạch sau 1 vòng sửa |
| **16** | Engine + luồng implement, migration 004 | `1231edd`..`53e787b` (6 commits) | Sạch sau 2 vòng sửa |
| **17** | ReviewEngine, migration 005 | `201ae23`, `47115c7` | Sạch sau 1 vòng sửa |
| **18** | Integrator + verify runner, migration 006 | `3312a4e`..`583bb18` (7 commits) | Sạch sau 2 vòng sửa |
| **19** | PermissionBroker + BudgetTracker | `9acd163`, `bcda6a0` | Sạch sau 1 vòng sửa (còn nợ cấu hình) |
| **20** | RpcServer + `core.lock` + một core mỗi repo | `1e31f8e`, `2fcd0d9` | Sạch sau 1 vòng sửa (còn nợ tranh chấp khởi động) |
| **21** | Recovery, điều khiển task, quyết định review | `dc659ab`, `824d2ec` | Sạch sau 1 vòng sửa (còn nợ luồng amend/resume) |
| **22** | CLI `orchestra run` / `status` / `decide` | `fdd766a`, `938a00c` | Sạch sau 1 vòng sửa (còn nợ ngắt kết nối/prompt) |
| **23** | E2E test suite với mock scenario-dir | `202537d`, `6576f5f` | Đã commit sửa, chưa re-review |

---

## 2. Kết quả rà soát độc lập (Scope: `583bb18..HEAD`)

Rà soát chuyên sâu mã nguồn tại HEAD phát hiện **5 lỗi nghiêm trọng (Critical)** đe dọa trực tiếp đến tính toàn vẹn và an toàn của hệ thống, cùng **11 lỗi quan trọng (Important)** trong điều phối luồng và CLI.

### 2.1. Nhóm lỗi Nghiêm trọng (Critical - Đã xác nhận trực tiếp qua đọc mã nguồn)

1. **[C0] Sập tiến trình RPC Server do truy xuất thuộc tính trên payload JSON null**
   - **Vị trí:** `packages/core/src/rpc/server.ts:185-198`
   - **Hiện tượng:** WebSocket `message` handler parse JSON: `req = JSON.parse(rawText)`. Nếu client gửi chuỗi `"null"`, `JSON.parse` trả về giá trị `null` mà không ném ngoại lệ. Dòng ngay sau đó gọi `const id = req.id ?? null;` gây ra ngoại lệ `TypeError: Cannot read properties of null (reading 'id')` chưa được bọc try/catch, làm sập toàn bộ tiến trình core hoặc ngắt kết nối bất thường.
   - **Hướng khắc phục:** Kiểm tra `typeof req === 'object' && req !== null`, nếu không trả về lỗi chuẩn JSON-RPC `-32600 (Invalid Request)`. Bọc toàn bộ handler trong try/catch an toàn.

2. **[C1] Bỏ lọt lệnh cấm và tự động cho phép lệnh nguy hiểm chứa cú pháp shell**
   - **Vị trí:** `packages/core/src/policy/command-match.ts:60-75` và `packages/core/src/policy/permission-broker.ts:100-140`
   - **Hiện tượng:**
     - Quy tắc `denyCommands` chỉ so khớp chuỗi bằng picomatch trên toàn bộ dòng. Các lệnh bọc như `sh -c "git push"`, đảo cờ `rm -fr` (so với `rm -rf *`), hay chuỗi lệnh `npm test && rm -rf ~` hoàn toàn không khớp mẫu deny và lọt qua.
     - Hàm `hasShellSyntax()` đã được viết ở `command-match.ts` nhưng **hoàn toàn không được sử dụng** trong `permission-broker.ts`. Khi cấu hình cho phép `npm run *`, một lệnh nguy hiểm như `npm run test && git push origin main` vẫn khớp tiền tố glob và được hệ thống **tự động duyệt (allow)** mà không hỏi ý kiến người dùng.
   - **Hướng khắc phục:** Phân tích cú pháp dòng lệnh thực tế: tách các toán tử shell (`&&`, `||`, `;`, `|`), bóc tách lệnh con trong subshell (`sh -c`, `bash -c`, `cmd /c`, `env`). Chuẩn hóa cờ cho các lệnh nhạy cảm (`rm`, `git`). Áp dụng nguyên tắc: **từ chối (deny) nếu bất kỳ lệnh thành phần nào bị deny**, và **chỉ tự động cho phép (allow) khi toàn bộ các lệnh thành phần đều nằm trong allow list và không chứa toán tử shell không an toàn**.

3. **[C2] Bỏ qua toàn bộ cấu hình phân quyền người dùng trong `serve.ts` và `run-once.ts`**
   - **Vị trí:** `packages/core/src/rpc/serve.ts:83-88` và `packages/core/src/cli/run-once.ts:200-205`
   - **Hiện tượng:** Khi khởi tạo `createPermissionBroker()`, cả hai nơi đều không truyền tham số `rules` (`denyCommands`, `allowCommands`, `defaultMode`, `network`) lấy từ `ConfigService`. Hệ thống luôn chạy với cấu hình mặc định trống, vô hiệu hóa toàn bộ các thiết lập bảo mật mà người dùng định nghĩa trong `.orchestra/config.json`.
   - **Hướng khắc phục:** Truyền cấu hình `permissions` từ `ConfigService` vào broker; đọc lại quy tắc động từ `configService.get()` tại mỗi thời điểm đưa ra quyết định duyệt quyền. *(Lưu ý: Phải sửa C1 trước C2 để tránh việc nối config sẽ tự động duyệt các lệnh chứa shell injection).*

4. **[C3] Tranh chấp dữ liệu và xung đột tiến trình do chạy Recovery trước khi chiếm Lock**
   - **Vị trí:** `packages/core/src/rpc/serve.ts:75, 100, 147`
   - **Hiện tượng:** `openStore()`, `recover()`, và `purgeOldTasks()` được gọi ở các dòng 75-107, trong khi `acquireCoreLock(repoPath, ...)` chỉ được gọi mãi ở dòng 147 (sau khi đã mở HTTP/WS server). Nếu có hai tiến trình core cùng được kích hoạt trên một repository, cả hai sẽ đồng thời truy cập SQLite, cùng chạy phục hồi, tranh chấp worktree và tiêu diệt lẫn nhau trước khi một bên kịp nhận ra lock đã tồn tại.
   - **Hướng khắc phục:** Đảo thứ tự: kiểm tra và chiếm `acquireCoreLock` ngay từ bước đầu tiên trước khi mở cơ sở dữ liệu, chạy recovery hay khởi động HTTP server.

5. **[C4] Tranh chấp ghi đè lock và xóa nhầm lock của tiến trình khác**
   - **Vị trí:** `packages/core/src/rpc/lock.ts:170-185`
   - **Hiện tượng:**
     - Khi phát hiện lock cũ không còn phản hồi (stale lock), hàm thực hiện `unlinkSync(lockFile)` rồi gọi `writeFileSync(lockFile, json, { mode: 0o600 })` mà không dùng cờ nguyên tử `wx`. Hai tiến trình cùng phát hiện stale lock sẽ ghi đè lên nhau.
     - Hàm `releaseCoreLock(repoPath)` thực hiện `rmSync(file, { force: true })` mà không kiểm tra PID hoặc token sở hữu. Một tiến trình cũ hoặc tiến trình phụ khi thoát có thể xóa nhầm file lock của một core hợp lệ đang chạy.
   - **Hướng khắc phục:** Áp dụng cơ chế thay thế lock an toàn (ghi vào file tạm rồi đổi tên nguyên tử bằng `renameSync`). Trong `releaseCoreLock`, chỉ xóa file khi nội dung lock khớp với PID và token của chính tiến trình đó.

---

### 2.2. Nhóm lỗi Quan trọng (Important)

1. **[I1] Tạm dừng task (Pause / Budget Pause) không hủy các run đang thực thi**
   - `packages/core/src/orchestrator/engine.ts:960-975`: `task.pause` chỉ đổi trạng thái task nhưng để mặc các run đang chạy tiếp tục thực hiện và tiêu tốn tài nguyên. Đặc biệt khi cạn ngân sách (`budget_pause`), việc không hủy run vi phạm mục tiêu khống chế chi phí của người dùng.
2. **[I2] Treo task khi amend plan không thêm subtask mới; planner nhìn thấy code cũ; mất feedback khi khởi động lại**
   - `packages/core/src/orchestrator/engine.ts:655-675`: Khi người dùng yêu cầu `request_changes`, task chuyển sang `running`. Nếu planner không bổ sung subtask mới (hoặc trả về rỗng), engine không có subtask nào để chạy và không kích hoạt lại `integrate()`, khiến task bị kẹt vĩnh viễn ở trạng thái `running`.
   - `packages/core/src/orchestrator/planner.ts:153-158`: Khi gọi `attemptAmend`, worktree được tạo với `startPoint: task.baseCommit`. Lúc này các subtask trước đó đã merge vào `integrationBranch`, nhưng planner lại nhìn thấy cây mã nguồn cũ lúc chưa làm gì.
   - Nội dung phản hồi (`feedback`) không được lưu vào cơ sở dữ liệu; nếu core khởi động lại hoặc task bị pause giữa chừng, thông tin yêu cầu sửa đổi của người dùng sẽ biến mất hoàn toàn.
3. **[I3] Cơ chế phục hồi (Recovery) bỏ rơi các subtask `in_review`, `approved` và `integrate_fix` dở dang**
   - `packages/core/src/orchestrator/recovery.ts:108-115`: Hàm phục hồi chỉ duyệt các task có trạng thái `running` để gọi `tickTask()`. Nếu một subtask đang ở trạng thái `in_review`, `approved`, hoặc quá trình tích hợp (`integrate_fix`) bị gián đoạn, recovery không đưa chúng vào luồng xử lý tiếp theo.
4. **[I4] Tiêu diệt tiến trình mồ côi dựa thuần túy vào PID không an toàn**
   - `packages/core/src/orchestrator/recovery.ts:37-41`: Kiểm tra `isAlive(r.pid)` và lập tức gọi `killTree(r.pid)` mà không kiểm tra tên lệnh hay thời điểm khởi tạo tiến trình. Sau khi máy khởi động lại hoặc qua thời gian dài, OS có thể tái cấp phát PID cho một tiến trình hệ thống khác không liên quan.
5. **[I5] Recovery cập nhật trực tiếp DB bỏ qua TaskService và EventPublisher**
   - `packages/core/src/orchestrator/recovery.ts:31-35`: Cập nhật trạng thái run thất bại bằng `store.runs.update()` trực tiếp vào DB, không bắn sự kiện `run.ended` qua bus, khiến các client đang theo dõi bị lệch trạng thái hiển thị.
6. **[I6] Khôi phục worktree khi retry/reassign không fail-closed**
   - `packages/core/src/workspace/workspace-manager.ts:232-243`: `cleanWorktreeToCommit` nuốt lỗi khi stash thất bại (`try { await this.saveUncommitted... } catch {}`). Nếu stash lỗi, hàm vẫn tiếp tục chạy `reset --hard` và `clean -ffd`, làm mất vĩnh viễn dữ liệu chưa commit của agent. Đồng thời hàm không checkout về đúng nhánh subtask nếu worktree đang ở trạng thái detached.
7. **[I7] Các hàm điều khiển task (`skipSubtask`, `retrySubtask`, `reassignSubtask`) thiếu kiểm tra trạng thái task cha**
   - `packages/core/src/orchestrator/engine.ts:534, 610`: Có thể gọi skip hoặc retry một subtask ngay cả khi task cha đã kết thúc (`completed`, `failed`) hoặc khi một run của chính subtask đó vẫn đang chạy song song.
8. **[I8] Quyết định `merge` làm dở dang repo chính khi gặp xung đột; `decideReview` thiếu đồng bộ**
   - `packages/core/src/orchestrator/engine.ts:638-650`: Khi người dùng chọn `merge` nhánh tích hợp vào nhánh hiện tại của repo chính, nếu git merge gặp xung đột, repo chính bị bỏ lại ở trạng thái dở dang (`MERGE_HEAD`), chưa được tự động abort/clean. Việc kiểm tra trạng thái task trong `decideReview` không nằm trong mutex khóa, dễ bị race condition khi nhận nhiều RPC cùng lúc.
9. **[I9] RPC Server không phân loại loại client (`clientKind`)**
   - `packages/core/src/rpc/server.ts:215-230`: Đối xử với mọi client (CLI, extension, probe kiểm tra) như nhau, chưa ghi nhận và phân tách hành vi giữa IDE và CLI đầu cuối.
10. **[I10] Khiếm khuyết điều khiển và giao tiếp dòng lệnh trong `orchestra run`**
    - `packages/core/src/cli/run.ts:90-250`: CLI bị treo khi việc sửa plan gặp lỗi; không xử lý sự kiện ngắt kết nối đột ngột của WebSocket core (`onClose`); readline prompt không được hủy kịp thời khiến tiến trình Node.js không thể thoát; nhập sai ký tự trong review decision tự động rơi về `keep_branch`; khi chọn `request_changes` không có prompt nhập feedback; mở biến môi trường `$EDITOR` lỗi khi chứa tham số (như `code --wait` trên POSIX) hoặc đường dẫn có khoảng trắng trên Windows.
11. **[I11] Bộ kiểm thử E2E lỏng lẻo và thiếu kiểm chứng luồng hoàn chỉnh**
    - `e2e/core/core.test.ts`: Ca 1 không kiểm tra log verify; Ca 4 chấp nhận subtask `skipped` dù mục tiêu kiểm tra xử lý xung đột merge; Ca 7 có điều kiện dừng quá rộng; Ca 8 không đảm bảo tiến trình bị ngắt đúng lúc đang chạy run. Chưa có kịch bản E2E kiểm tra toàn bộ luồng thông qua CLI `orchestra run` với mock agent.

---

## 3. Bảng đối chiếu nợ kỹ thuật (Carry-over Task 19/20/21)

| Hạng mục | Task gốc | Trạng thái thực tế tại HEAD | Bằng chứng mã nguồn |
| :--- | :--- | :--- | :--- |
| Nối cấu hình permissions từ config vào Broker | Task 19 | **NOT DONE** | `serve.ts:83` và `run-once.ts:200` gọi `createPermissionBroker` không có `rules`. |
| Ngăn chặn vượt quyền bằng toán tử shell / subshell | Task 19 | **NOT DONE** | `command-match.ts` chỉ match toàn bộ dòng; `hasShellSyntax` không được dùng. |
| Bổ sung `HOME`/`USERPROFILE` vào danh sách biến nhạy cảm | Task 19 | **NOT DONE** | Chưa xuất hiện trong danh sách cấm môi trường ở `permission-broker.ts`. |
| Khóa đơn lõi mỗi repo trước khi mở DB | Task 20 | **NOT DONE** | `serve.ts:100` gọi `recover()` trước `acquireCoreLock` dòng 147. |
| Thay thế và giải phóng Lock nguyên tử an toàn | Task 20 | **NOT DONE** | `lock.ts:176` unlink rồi write thường; `releaseCoreLock` xóa không kiểm tra PID. |
| Cơ chế phục hồi nhặt lại subtask in_review/approved | Task 21 | **NOT DONE** | `recovery.ts:108` chỉ lọc và duyệt task có trạng thái `running`. |
| Xử lý dứt điểm run khi tạm dừng task | Task 21 | **PARTIAL** | Chờ quyết định kiến trúc: pause thường vs. pause do cạn ngân sách. |
| Ràng buộc trạng thái cho retry / skip / reassign | Task 21 | **NOT DONE** | `engine.ts:610` chuyển trạng thái subtask mà không kiểm tra task cha. |
| Rollback repo chính khi merge nhánh tích hợp thất bại | Task 21 | **NOT DONE** | `engine.ts:638` không bọc try/catch để `git merge --abort`. |

---

## 4. Kế hoạch làm cứng hệ thống: "P1.R Hardening" (Trước Task 24)

Kế hoạch chia thành 5 đợt (R1 → R5) theo thứ tự ưu tiên phụ thuộc nghiêm ngặt. Mỗi đợt tuân thủ quy trình TDD (viết test tái hiện lỗi trước, sửa code tối thiểu để test xanh, chạy toàn bộ test suite).

```dot
digraph hardening_plan {
    rankdir=LR;
    R1 [label="R1: Bảo mật lệnh\n(C1, C2)"];
    R2 [label="R2: Core Lock & RPC\n(C0, C3, C4)"];
    R3 [label="R3: Engine & Recovery\n(I1-I8)"];
    R4 [label="R4: CLI & Prompt UX\n(I9, I10)"];
    R5 [label="R5: E2E & Mock G1\n(I11)"];

    R1 -> R2 -> R3 -> R4 -> R5;
}
```

### R1. Bảo mật lệnh & Khớp quy tắc (Ưu tiên cao nhất)
*Phải hoàn thành trước khi nối config, tránh mở rộng lỗ hổng shell injection.*
- **Phân tách và chuẩn hóa câu lệnh:**
  - Viết parser phân rã câu lệnh theo các toán tử shell: `&&`, `||`, `;`, `|`.
  - Nhận diện và bóc tách các subshell: `sh -c "..."`, `bash -c "..."`, `cmd /c "..."`, `env VAR=val ...`.
  - Chuẩn hóa cờ lệnh: gom nhóm cờ cho `rm` (nhận diện `-fr`, `-rf`, `-r -f`, `--recursive --force`), bóc tách các tham số cấu hình của git (`git -c key=val push`).
- **Quy tắc phán quyết Broker:**
  - Lệnh bị từ chối (`deny`) nếu **bất kỳ** lệnh con nào khớp danh sách cấm.
  - Lệnh chỉ được tự động cho phép (`allow`) nếu **tất cả** các lệnh con đều khớp danh sách cho phép VÀ không chứa toán tử shell không an toàn.
  - Bổ sung `HOME`, `USERPROFILE` vào danh sách biến môi trường nhạy cảm.
- **Nối cấu hình:**
  - Nối `config.permissions` từ `ConfigService` vào broker ở `serve.ts` và `run-once.ts`. Đảm bảo broker đọc cấu hình mới nhất tại mỗi lần giải quyết yêu cầu cấp quyền.

### R2. Đơn lõi mỗi Repo & RPC Server tin cậy
- **Đảm bảo tính duy nhất của Core:**
  - Đưa `acquireCoreLock(repoPath)` lên đầu hàm `serve()`, trước khi `openStore()` và `recover()`.
  - Thực hiện thay thế lock cũ nguyên tử: ghi nội dung vào file tạm (`core.lock.tmp.<pid>`), sau đó dùng `renameSync` để thay thế.
  - Sửa `releaseCoreLock`: chỉ xóa file khi nội dung file lock trùng khớp với PID và token của chính core đang thoát.
- **Làm cứng RPC Server:**
  - Kiểm tra tính hợp lệ của JSON payload: từ chối các giá trị không phải object hoặc `null` với mã lỗi chuẩn `-32600`.
  - Bọc try/catch toàn bộ vòng nhận message để một kết nối lỗi không làm sập server.
  - Bổ sung thời gian chờ xác thực (`authTimeoutMs` = 5000ms): ngắt kết nối nếu client không gửi `hello` hợp lệ trong thời gian quy định.
  - Thêm giới hạn dung lượng frame WebSocket (`maxPayload` = 10MB).
  - Nhận diện và lưu trữ `clientKind` ('cli' | 'ide' | 'probe') từ tham số gọi `hello`.
  - Áp dụng `BEGIN IMMEDIATE` trong migration SQLite (`migrate.ts`) để triệt tiêu race condition khi khởi tạo bảng.

### R3. Làm cứng Orchestrator Engine & Cơ chế Phục hồi
- **Chuẩn hóa Recovery:**
  - Cập nhật trạng thái run thông qua `TaskService` và phát sự kiện `run.ended`.
  - Kiểm tra thông tin tiến trình thực sự trước khi kill: đọc command line của tiến trình qua `/proc` hoặc PowerShell `Get-CimInstance` để chắc chắn đó là tiến trình của agent mồ côi, tránh giết nhầm tiến trình khác.
  - Phục hồi toàn diện: quét và kích hoạt lại các subtask ở trạng thái `in_review`, `approved`, và các lượt tích hợp dở dang.
- **Hoàn thiện luồng `amend`:**
  - Thiết lập worktree của planner dựa trên commit hiện tại của `task.integrationBranch` (thay vì `task.baseCommit`).
  - Lưu trữ `amend_feedback` vào cơ sở dữ liệu (`tasks.metadata` hoặc bảng phụ) để không bị mất khi restart/pause.
  - Xử lý tình huống amend không thêm subtask: nếu không có subtask mới, tự động kích hoạt `integrate()` để chuyển task về trạng thái sẵn sàng review thay vì bị treo.
- **An toàn Worktree & Task Controls:**
  - `cleanWorktreeToCommit`: chuyển sang cơ chế fail-closed. Nếu lệnh lưu stash thất bại, ném ngoại lệ dừng lại ngay; luôn checkout về đúng branch của subtask.
  - Thêm tiền điều kiện trạng thái cho `skipSubtask`, `retrySubtask`, `reassignSubtask` (từ chối nếu task cha đã hoàn tất hoặc run đang chạy).
  - Tự động `git merge --abort` và làm sạch repo chính nếu lệnh merge nhánh tích hợp thất bại trong `decideReview`. Bọc `decideReview` trong mutex.

### R4. Cải thiện trải nghiệm CLI `orchestra run` & Quản lý Prompt
- **Khả năng phục hồi kết nối:**
  - Đăng ký `client.onClose` trong `runRun`: khi mất kết nối tới core, ghi log cảnh báo và thử kết nối lại từ sequence event cuối cùng (`sinceSeq`), hoặc kết thúc với mã lỗi rõ ràng nếu core biến mất.
- **Quản lý tương tác dòng lệnh (Prompt):**
  - Gắn `AbortSignal` vào tất cả các lời gọi `promptLine`. Khi task chuyển sang trạng thái kết thúc, lập tức abort các prompt đang mở để đóng readline và giải phóng tiến trình.
  - Khi người dùng chọn `request_changes`, mở prompt yêu cầu nhập nội dung phản hồi (`feedback`), truyền kèm vào RPC `review.decide`.
  - Từ chối các ký tự lựa chọn không hợp lệ, yêu cầu người dùng nhập lại thay vì âm thầm mặc định chọn `keep_branch`.
  - Bắt buộc phải có cờ `--yes` khi stdin không phải là terminal (TTY). Từ chối tự động phê duyệt nếu chạy không có TTY mà thiếu `--yes`.
- **Hỗ trợ Editor:**
  - Phân tách lệnh `$EDITOR` an toàn trên POSIX (hỗ trợ `code --wait`), quote chuẩn xác đường dẫn chứa khoảng trắng trên Windows.

### R5. Củng cố bộ kiểm thử E2E & Kịch bản G1 Mock trọn vẹn
- **Siết chặt các ca kiểm thử hiện có (`e2e/core/core.test.ts`):**
  - Ca 1: Khẳng định các lệnh verify được thực thi thực sự và có ghi nhận trong file log tích hợp.
  - Ca 4: Khẳng định mọi subtask phải ở trạng thái `merged`, không chấp nhận trạng thái lỏng lẻo `skipped`.
  - Ca 7: Kiểm tra chính xác số lần thử thất bại do vi phạm schema trước khi bị đánh dấu failed/blocked.
  - Ca 8: Đảm bảo tiến trình core bị ngắt chính xác trong lúc agent đang chạy run (dựa vào cờ hoặc file đánh dấu).
- **Xây dựng kịch bản E2E hình mẫu G1 thông qua CLI `orchestra run`:**
  - Sử dụng mock agents để chạy một kịch bản đầy đủ: khởi động qua `orchestra run`, 2 agent triển khai song song, 1 reviewer yêu cầu sửa đổi, agent sửa lỗi thành công, reviewer duyệt, chạy kiểm tra verify xanh, kết thúc với quyết định `keep_branch`.
  - Kiểm tra dọn dẹp môi trường: kiểm tra danh sách nhánh git (`for-each-ref`) xác nhận toàn bộ các nhánh tạm thời đã được thu dọn, chỉ giữ lại nhánh tích hợp.

---

## 5. Quyết định kiến trúc đã chốt (2026-10-29)

### Cơ chế hoạt động của `task.pause` và Dừng do Cạn ngân sách (Budget Pause)
- **Bối cảnh:** Hiện tại, lệnh `task.pause` chỉ đổi trạng thái task sang `paused`, các run đang thực thi của subtask vẫn tiếp tục chạy ngầm cho đến khi hoàn thành turn.
- **Quyết định đã chọn (Phương án A - Người dùng chốt ngày 2026-10-29):**
  - **Tạm dừng thủ công (`task.pause` thông thường):** Cho phép các run đang thực thi chạy nốt turn hiện tại để không lãng phí kết quả công việc đang dở.
  - **Tạm dừng do cạn ngân sách (`budget_pause`):** Lập tức kích hoạt lệnh hủy (`cancel`) toàn bộ các run đang chạy để ngăn chặn phát sinh thêm bất kỳ chi phí API nào.
  *(Quy tắc này sẽ được hiện thực hóa trong đợt làm cứng R3).*

---

## 6. Lộ trình công việc tiếp theo sau P1.R

1. **Task 24 (P1.14): Adapter Codex / Agent Client Protocol (ACP)**
   - Lưu ý quan trọng: Gói `@zed-industries/codex-acp` hiện đã ngừng phát triển (deprecated).
   - Đánh giá chuyển sang sử dụng gói `@agentclientprotocol/codex-acp`. Ghim phiên bản cụ thể trong `package.json`.
   - Kiểm tra tương thích binary và đường dẫn thực thi trên môi trường Windows (`win32`).
2. **Task 25 (P1.15): `orchestra-mcp`**
   - Triển khai máy chủ MCP cung cấp công cụ tương tác cho các agent ngoại vi.
3. **Đóng gói và Tích hợp liên tục:**
   - Chạy lại quy trình tạo Single Executable Application (`pnpm build:sea`).
   - Khởi tạo quy trình CI (GitHub Actions) để tự động hóa typecheck, lint, và test suite trên đa nền tảng (Linux, Windows).
4. **Đánh giá toàn diện nhánh P1:**
   - Tiến hành rà soát toàn bộ nhánh với mô hình mạnh nhất trước khi tích hợp vào nhánh chính.
   - Xử lý các mục nợ kỹ thuật tồn đọng từ P0 (`docs/handover.md` §10).
5. **Cổng kiểm thử G1 với Agent thực tế:**
   - Chạy kịch bản hoàn chỉnh với Claude Code và Codex thực tế.
   - **Bắt buộc xin ý kiến phê duyệt của người dùng trước khi chạy** do tiêu tốn hạn mức API thực tế.

---

## 7. Quy tắc thực thi và Lệnh môi trường

- **Phương pháp thực hiện:** Áp dụng quy trình SDD cho từng gói sửa lỗi (R1 → R5). Tuyệt đối tuân thủ TDD: viết test thất bại trước khi viết mã nguồn sửa đổi.
- **Mô hình AI:** Với các gói mã nguồn nhạy cảm về bảo mật (R1), RPC/Lock (R2), và Engine điều phối (R3), bắt buộc sử dụng mô hình có năng lực cao nhất cho cả khâu lập trình lẫn khâu review.
- **Lệnh kiểm tra môi trường:**
  ```bash
  # Kiểm tra kiểu dữ liệu
  pnpm typecheck

  # Kiểm tra quy chuẩn mã nguồn
  pnpm lint

  # Chạy toàn bộ bộ kiểm thử tự động
  pnpm test

  # Chạy riêng bộ kiểm thử e2e
  pnpm --filter @orchestra/e2e test
  ```
