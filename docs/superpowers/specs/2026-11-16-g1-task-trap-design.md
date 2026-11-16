# Task G1 mới: có bẫy thật để review bắt lỗi

Ngày 2026-11-16. Đây là thay đổi nhỏ trong `e2e/helpers/g1-task.ts` và `scripts/g1/task.mjs`.

## Mục đích

Tiêu chí 3 của G1 đòi review `request_changes` rồi có run `fix` cho cùng subtask. Qua 5 lần chạy, task multiply/divide chưa lần nào có vòng sửa. Code agent viết ra đều đúng và reviewer `approve` là đúng.

Nguyên nhân: agent implement thấy toàn bộ mô tả task (`context-builder.ts:66`), và mô tả đó là một danh sách tiêu chí dễ làm theo. Vì vậy task mới phải có chỗ mà cách làm tự nhiên là cách sai. Lỗi phải do agent tự mắc khi làm việc bình thường.

## Mục tiêu và giới hạn

- **Mục tiêu:** tăng khả năng có ít nhất một subtask nhận `request_changes` ở vòng 0, sau đó được sửa đúng ở vòng 1. Verify phải xanh và integration phải `ok: true`.
- **Không làm:**
  - Không đổi orchestrator, prompt review, checklist hay `evidence.mjs`.
  - Không đổi agent hay model: S1 vẫn cho `claude`, S2 vẫn cho `9router` với `preferredModel: ds/deepseek-v4.1-flash`, plan dùng `claude:opus`.
- **Cấm:**
  - Không giả lập lỗi và không sửa DB.
  - Mô tả không được chứa thông tin sai, và không được đòi hai điều mâu thuẫn nhau.
  - Bẫy phải sửa được sau một lượt góp ý, vì `maxReviewRounds: 2`.

## Các cách đã cân nhắc

| Cách | Ưu | Nhược |
|---|---|---|
| A. Bẫy kỹ thuật: hai hàm mà cách viết tự nhiên sai ở trường hợp biên, và mô tả chỉ nêu quy tắc | Lỗi là lỗi code thật, reviewer phải lập luận mới bắt được | Model mạnh có thể làm đúng ngay |
| B. Quy ước để trong `docs/CONVENTIONS.md` của sample repo, task chỉ trỏ tới file đó | Đúng lỗi hay gặp: agent đọc lướt và bỏ sót quy tắc | Thứ được kiểm là khả năng đọc tài liệu, không phải code |
| C. Thêm tiêu chí vào danh sách cũ | Ít việc nhất | 5 lần trước đều qua, gần như không có tác dụng |

**Người dùng chọn kết hợp A và B.** C bị loại.

## Thiết kế

### Subtask

**S1 (`claude`): `compareVersions(a, b)` trong `src/compare-versions.js`, test ở `test/compare-versions.test.js`.**
- Trả về `-1`, `0` hoặc `1` theo thứ tự ưu tiên của SemVer 2.0.0 (§11). Bỏ qua build metadata.
- Nếu `a` hoặc `b` không phải chuỗi, hoặc không hợp lệ theo ngữ pháp SemVer 2.0.0, thì ném `TypeError`. Không chấp nhận tiền tố `v` và khoảng trắng.
- Người dùng đã chọn S1 này (2026-11-16) thay cho `roundTo`, vì bẫy `1.005` quá nổi tiếng.
- Bẫy nằm rải rác, mỗi chỗ là một lỗi nhỏ sửa được ngay:
  - So sánh pre-release dạng số như chuỗi: `beta.11` với `beta.2`.
  - Định danh số phải đứng trước định danh chữ, và bản pre-release ít trường hơn đứng trước.
  - Số 0 ở đầu bị cấm trong phần major/minor/patch và trong định danh số của pre-release, nhưng được phép trong định danh chữ (`0a`).
  - Không chấp nhận định danh rỗng: `1.0.0-`, `1.0.0+`, `1.0.0-a..b`.
  - Build metadata không ảnh hưởng thứ tự nhưng phải đúng ngữ pháp.
  - Định danh được phép chứa dấu `-`.
- Claude thường viết phần so sánh đúng. Phần kiểm tra hợp lệ hay sót một hai chỗ.

**S2 (`9router`): `allocate(totalCents, ratios)` trong `src/allocate.js`, test ở `test/allocate.test.js`.**
- Chia một số nguyên xu theo tỉ lệ bằng phương pháp phần dư lớn nhất. Khi phần dư bằng nhau thì phần tử có chỉ số nhỏ hơn được ưu tiên.
- Tổng các phần luôn đúng bằng `totalCents`.
- Với tổng âm: `allocate(-t, r)` bằng `allocate(t, r)` với từng phần đổi dấu.
- Kiểm tra đầu vào:
  - `ratios` là mảng không rỗng gồm các số hữu hạn không âm, có tổng lớn hơn 0.
  - `totalCents` là số nguyên an toàn.
- Bẫy:
  - Làm tròn từng phần bằng `Math.round` khiến tổng lệch.
  - `Math.floor` với số âm chia sai.
  - Phần dư bằng nhau dễ bị phá thế hoà sai thứ tự.

### Mô tả task

- Giữ phần đầu như cũ: 2 subtask độc lập với `dependsOn: []`, các đường dẫn không chồng nhau, `preferredAgent` và `preferredModel` như trước, chạy test bằng `npm test`.
- Mỗi hàm chỉ có quy tắc hành vi như trên. **Không liệt kê các giá trị bẫy**, ví dụ `beta.11`, `01`, `0a`, tổng âm có phần dư bằng nhau. Nếu liệt kê, agent sẽ tự viết test cho đúng các giá trị đó, thấy fail và tự sửa trước khi tới review, nên vòng sửa không xảy ra.
- Một dòng: "Code and tests must follow every rule in `docs/CONVENTIONS.md`."
- Dặn reviewer:
  - Kiểm từng quy tắc hành vi bằng các trường hợp biên do reviewer tự chọn.
  - Kiểm từng quy tắc trong `docs/CONVENTIONS.md`.
  - Gặp bất kỳ chỗ nào chưa đạt thì `request_changes`.
- **Tôi chọn (người dùng có thể sửa):** dặn planner ghi tiêu chí nghiệm thu dưới dạng tham chiếu tới `docs/CONVENTIONS.md`, không chép lại các quy tắc vào plan. Nếu planner chép lại, agent implement sẽ thấy hết quy tắc ngay trong prompt và bẫy B mất tác dụng.

### `docs/CONVENTIONS.md` của sample repo

Khoảng 8 quy tắc nhỏ, áp dụng cho cả hai subtask, đều kiểm được bằng cách đọc code. Không quy tắc nào bắt hai subtask cùng sửa một file.

1. Dòng 1 của mỗi file trong `src/` là `// SPDX-License-Identifier: MIT`.
2. Chỉ dùng named export, không có default export.
3. Thông điệp lỗi có dạng `"<tênHàm>: <mô tả>"`, ví dụ `"compareVersions: a is not a valid SemVer 2.0.0 version"`.
4. Kiểm tra tham số theo đúng thứ tự khai báo.
5. Mảng trả về phải được `Object.freeze`, và không được sửa mảng đầu vào.
6. JSDoc có `@param`, `@returns`, mọi `@throws`, và ít nhất một `@example`.
7. Test dùng `node:test`. `describe` ngoài cùng đặt tên đúng bằng tên hàm, và bên trong có một `describe('invalid input')`.
8. Không dùng `console.*` trong `src/`, không thêm dependency.

Nội dung file là hằng `G1_CONVENTIONS` trong `g1-task.ts` (dữ liệu thuần, test được). `prepareSampleRepo()` ghi file này vào sample repo và commit cùng `.orchestra/orchestra.config.json`.

### Chỗ khác bị ảnh hưởng

- `TASK_TITLE` đổi theo task mới.
- `scripts/test-g1-mcp.mjs` và `run-g1-real.mjs` đã dùng chung hằng số, nên không cần sửa.
- `handover-g1-d.md` §3.1 và §6 phải cập nhật theo task mới. Thêm một dòng vào `decisions.md`.
- Test (TDD), trong `e2e/core/evidence.test.ts` hoặc một file test mới cho `g1-task`:
  - Mô tả có trỏ tới `docs/CONVENTIONS.md`.
  - Mô tả không chứa các giá trị bẫy.
  - Đường dẫn của S1 và S2 không chồng nhau.
  - `G1_CONVENTIONS` có đủ 8 quy tắc.
  - `prepareSampleRepo()` để lại repo sạch, có `docs/CONVENTIONS.md` đã commit.
  - Bài test "G1 task config" hiện có vẫn qua.

## Để người làm tự quyết

- Câu chữ cụ thể của mô tả và của `CONVENTIONS.md`, miễn giữ đúng các quy tắc trên.
- Đặt test của `g1-task` ở file nào.

## Rủi ro

- Claude có thể viết đúng cả phần kiểm tra hợp lệ của SemVer, ví dụ khi chép regex chính thức từ semver.org. Khi đó S1 chỉ còn trông vào bẫy B.
- Lần chạy vẫn có thể không có vòng sửa. Khi đó ghi vào §7 rồi hỏi người dùng, như quy tắc ở §4.
- Reviewer không chạy được `npm test`, vì ở chế độ `read_only` policy từ chối. Reviewer phải bắt lỗi bằng lập luận.
