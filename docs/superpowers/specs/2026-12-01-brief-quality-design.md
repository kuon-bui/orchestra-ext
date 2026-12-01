# Kiểm brief mơ hồ trong plan

Ngày 2026-12-01. Nhánh `feat/brief-quality`, tách từ `feat/p5` (`9dbe261`, PR #7 đang mở). Thay đổi nhỏ: bản thiết kế ngắn.

## 1. Mục đích

Nguyên tắc người dùng đưa ra: chỉ truyền ngữ cảnh cần thiết cho agent con, và lệnh giao việc phải đủ chi tiết (mục tiêu, ràng buộc, định dạng đầu ra, tiêu chí hoàn thành). Lỗi hay gặp nhất là orchestrator giao việc quá mơ hồ.

Hiện trạng: cô lập context đã đạt (mỗi run một session mới, chỉ nhận `ORCHESTRA_TASK.md`). Chỗ hở: brief của subtask do planner LLM viết, core chỉ kiểm schema và đồ thị phụ thuộc. Plan có `description: ""`, `acceptance: ["It works correctly"]`, `paths: []` vẫn qua, và lỗi chỉ lộ ra ở review, tốn vòng.

## 2. Mục tiêu, ngoài phạm vi, điều cấm

**Mục tiêu**: core phát hiện brief mơ hồ bằng quy tắc cố định (không gọi LLM), gửi planner viết lại **một lần**, vẫn mơ hồ thì lưu plan kèm cảnh báo và màn duyệt plan hiện cảnh báo đó. (Người dùng chốt cách C.)

**Ngoài phạm vi**

- Giới hạn độ dài các phần trong `ORCHESTRA_TASK.md`: người dùng bỏ hẳn (2026-12-01); task file giữ nguyên.
- Ngưỡng độ dài tối thiểu cho `description` và tiêu chí: người dùng bỏ (2026-12-01).
- Tóm tắt bằng LLM; cấu hình quy tắc qua `config` (hằng số trong code); hiện cảnh báo qua MCP/CLI/chat.
- Chặn approve plan mơ hồ do người dùng tự sửa (chỉ hiện cảnh báo trên UI).

**Điều cấm**

- Kiểm brief không bao giờ làm task fail hay chặn approve: nó chỉ gây một lần viết lại và cảnh báo.
- Không thêm vòng planner ngoài `MAX_PLAN_ATTEMPTS` (3) hiện có.

## 3. Cách làm đã cân nhắc

| Cách | Được | Mất |
| --- | --- | --- |
| A. Chỉ cảnh báo trên màn duyệt | Rẻ nhất | Task `mode: auto` tự duyệt, không ai thấy |
| B. Coi là lỗi, gửi lại planner tới hết lượt | Ép brief tốt | Quy tắc bắt nhầm có thể làm task fail |
| **C. Gửi lại một lần, vẫn mơ hồ thì lưu kèm cảnh báo** | Task auto vẫn được sửa một lần; bắt nhầm không làm fail | Thêm một run planner khi brief mơ hồ |

Người dùng chọn **C** (2026-12-01).

## 4. Thiết kế

### 4.1 Quy tắc kiểm brief: `findVagueBriefs(plan)` trong `@orchestra/protocol`

Hàm thuần, đặt ở `protocol` để core và web-ui dùng chung (web-ui đã tự tính overlap ở client; làm tương tự, không cần RPC mới, và tự có cảnh báo cho plan người dùng sửa). Trả `BriefWarning[]`: `{ key, field: 'description' | 'paths' | 'acceptance', reason, text? }`.

Với mỗi subtask:

- `description` rỗng sau khi trim → `reason: 'empty_description'`.
- `paths` rỗng → `reason: 'no_paths'`.
- Mỗi mục `acceptance` chứa cụm mơ hồ **và** không có "mỏ neo cụ thể" → `reason: 'vague_criterion'`, `text` là tiêu chí đó.
  - Cụm mơ hồ (không phân biệt hoa thường): `works correctly`, `works properly`, `works as expected`, `as expected`, `properly`, `correctly`, `is correct`, `no errors`, `without errors`, `handles errors`, `is implemented`, `is done`, `hoạt động đúng`, `chạy đúng`, `như mong đợi`, `không lỗi`.
  - Mỏ neo cụ thể: có backtick hoặc ngoặc kép, chữ số, tên dạng `camelCase`/`snake_case`/`PascalCase` có từ hai phần, đường dẫn hoặc tên file (có `/` hoặc `.ext`), hoặc `()`.

Danh sách cụm và mỏ neo là hằng số được export, test bám vào chúng.

### 4.2 Planner: một lần viết lại

`readPlan` vẫn trả plan hợp lệ; thêm `warnings.briefs = findVagueBriefs(plan)` vào `PlanSemantics.warnings` (cạnh `overlaps`, `models`), nên nó vào payload `plan.proposed` như overlap.

Trong vòng lặp của `plan()` và `amend()`:

- Lần đầu có plan hợp lệ mà `briefs` khác rỗng, và còn lượt: giữ plan đó làm **dự phòng**, gửi lại planner với prompt sửa brief (hàm mới `buildBriefCorrectionPrompt(briefs)`, liệt kê từng subtask/field/lý do và nhắc rằng agent làm subtask chỉ thấy subtask của nó). Chỉ một lần mỗi lượt `plan()`/`amend()`.
- Lần viết lại cho plan hợp lệ (dù còn mơ hồ hay không) → dùng plan đó, kèm cảnh báo của nó.
- Lần viết lại thất bại (sai schema, run lỗi) và hết lượt → dùng plan dự phòng kèm cảnh báo, **không** fail task.
- Plan mơ hồ ở lượt cuối → lưu luôn kèm cảnh báo.

Ghi log `warn` `plan brief vague` với danh sách cảnh báo mỗi lần gửi lại.

### 4.3 Màn duyệt plan

`PlanApprovalScreen` gọi `findVagueBriefs(plan)` như đang gọi `checkFileScopeOverlap`, hiện khối cảnh báo màu vàng cùng kiểu: mỗi dòng `[S2] acceptance: "It works correctly"` kèm lý do đã dịch. Chuỗi mới trong `i18n.ts` (vi, en). Có `data-testid` cho khối này.

## 5. Kiểm thử

- `findVagueBriefs`: từng quy tắc; ca có mỏ neo không bị bắt (vd. ``"`parseX()` returns null for empty input and works correctly"``); plan tốt cho mảng rỗng.
- Planner: plan mơ hồ → đúng một lần gửi lại với prompt sửa brief; lần hai vẫn mơ hồ → lưu kèm `warnings.briefs`; lần hai sai schema và hết lượt → lưu plan dự phòng; plan tốt → không gửi lại. Cùng các ca cho `amend()`.
- Web-ui: màn duyệt hiện khối cảnh báo khi plan mơ hồ, không hiện khi plan tốt.
- E2E mock hiện có phải vẫn xanh: fixture plan trong `e2e/fixtures` có thể bị bắt là mơ hồ và tốn thêm một lượt planner. Builder kiểm tra; nếu bị bắt, sửa fixture cho cụ thể hơn chứ không nới quy tắc.

## 6. Để lại cho người làm

Câu chữ của prompt sửa brief và chuỗi UI; cách gắn `briefs` vào kiểu payload `plan.proposed` nếu kiểu đó được khai báo chặt; ghi quyết định vào `docs/decisions.md`.
