# Hướng dẫn dùng Orchestra trong VS Code và Antigravity IDE

Extension `orchestra-vscode` mở board Orchestra ngay trong IDE. Extension tự khởi chạy core đi kèm, nên không cần cài core riêng.

Trạng thái: chưa có bản phát hành nào. Hiện chỉ cài được từ file VSIX tự build (§1).

---

## 1. Build và cài VSIX từ file

VSIX build cho đúng nền tảng của máy đang chạy lệnh, vì file core (SEA) không cross-compile được. Các nền tảng: `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`.

```bash
pnpm install
pnpm run package:vsix                       # nền tảng hiện tại
pnpm run package:vsix --target <target>     # chọn target tường minh (CI dùng cách này)
```

Kết quả: `dist/vsix/orchestra-<version>-<target>.vsix` (khoảng 95 MB vì chứa core). Script chạy lần lượt: build web-ui, build SEA, build extension, chép core vào `packages/vscode/bin/`, rồi `vsce package`.

### Cài vào VS Code

- Giao diện: mở Extensions, bấm menu `...`, chọn **Install from VSIX...**, chọn file.
- Dòng lệnh: `code --install-extension dist/vsix/orchestra-<version>-<target>.vsix`

### Cài vào Antigravity IDE

Antigravity là bản fork của VS Code, nên cách cài giống hệt. Không cần Open VSX.

- Giao diện: Extensions, menu `...`, **Install from VSIX...**.
- Dòng lệnh: `antigravity --install-extension <file>` nếu lệnh `antigravity` có trong PATH. Nếu không, dùng `cli.js` nằm trong thư mục cài đặt của IDE (`resources/app/out/cli.js`), giống cách `scripts/g2/run-g2.mjs` làm.

Sau khi cài, mở một thư mục repo. Extension kích hoạt khi repo có `.orchestra/orchestra.config.json`, hoặc khi bạn mở view Orchestra ở activity bar, hoặc chạy lệnh `Orchestra: Open Board`.

---

## 2. Core được khởi chạy thế nào

Khi cần core, extension làm theo thứ tự:

1. Nếu repo đã có `core.lock` hợp lệ thì kết nối vào core đó.
2. Nếu chưa có thì khởi chạy file core ở chế độ `serve` cho repo đang mở, chờ `core.lock` rồi kết nối.

Core sống độc lập với cửa sổ IDE. Đóng cửa sổ không giết core đang chạy task.

Khi gửi `hello`, extension báo `clientName` là tên IDE (`Visual Studio Code`, `Antigravity IDE`), và `clientKind` là `ide`. Core lưu thông tin này cho `task.create`, `permission.respond` và `review.decide`, để biết thao tác nào làm từ IDE.

### Setting

| Setting | Mặc định | Ý nghĩa |
|---|---|---|
| `orchestra.corePath` | `""` | Đường dẫn tới file core tự chọn. Để trống thì dùng file đóng kèm VSIX (`<extension>/bin/orchestra-core(.exe)`). Dùng khi phát triển extension. |
| `orchestra.coreEnv` | `{}` | Biến môi trường thêm cho tiến trình core. Ví dụ `{ "ORCHESTRA_HOME": "D:/orchestra-data" }` để tách thư mục dữ liệu. |
| `orchestra.notifications` | `true` | Hiện thông báo native khi Orchestra cần bạn (quyền, duyệt kế hoạch, review, subtask lỗi). Xem phần 2.1. |

Không tìm thấy core thì status bar hiện lỗi `Orchestra` (tooltip liệt kê các đường dẫn đã thử). Bấm vào đó để mở Settings.

Agent (Claude, 9router) và model lấy từ `~/.orchestra/config.json` như khi dùng CLI. Extension không sửa file này.

### 2.1. Thông báo native

Khi Orchestra cần bạn mà bạn không nhìn vào board, extension hiện thông báo của IDE:

| Sự kiện | Nút |
|---|---|
| Agent xin quyền chạy lệnh hoặc ghi file | `Allow once`, `Reject` (tên lấy từ core), `Open Board` |
| Kế hoạch chờ duyệt | `Approve Plan`, `Open Board` |
| Task chờ review | `Open Board` |
| Subtask `failed` hoặc `blocked` | `Open Board` |
| Task dừng vì vượt ngân sách | `Open Board` |

- Bấm `Allow once`/`Reject`/`Approve Plan` là trả lời ngay từ thông báo. Core ghi quyết định này là làm từ IDE, giống khi bấm trên board.
- `Open Board` mở board và chọn đúng task và màn hình (board, kế hoạch hoặc diff).
- Không có nút merge trên thông báo review: quyết định đó cần xem diff. Retry, Skip, Reassign của subtask lỗi nằm trên board.
- Nếu yêu cầu quyền đã được trả lời (từ board, hoặc hết 120 giây) thì bấm nút chỉ báo `this request was already answered`, không gửi gì cho core.
- Không hiện thông báo khi cửa sổ IDE đang focus và board đang hiển thị, vì board đã hiện sẵn việc đó. Tắt hẳn bằng `"orchestra.notifications": false`.

### 2.2. Tạm dừng và tiếp tục task

- Thẻ task trên board (và đầu màn Result Review) có nút `Pause` khi task đang `planning`/`running`/`integrating`, và `Resume` khi task `paused`, kèm lý do dừng.
- Task vượt ngân sách thì core tự dừng nó và huỷ các run đang chạy. Board hiện `Budget exceeded: $5.88 of $5.00` và ô **New budget (USD)** điền sẵn `ceil(đã tiêu) + hạn mức` (ở đây $11). Sửa nếu muốn rồi bấm `Resume`: hạn mức mới phải lớn hơn số đã tiêu, nếu không nút bị khoá. Ngân sách token và thời gian làm giống vậy, theo đơn vị riêng.
- Task bạn tự dừng thì `Resume` tiếp tục mà không đổi ngân sách.
- Khi task dừng vì ngân sách, extension báo `Orchestra: "<title>" paused: budget exceeded (...)` với nút `Open Board`. Việc tăng ngân sách chỉ làm trên board.

---

## 3. Chạy G2 tự động

`scripts/g2/run-g2.mjs` mở IDE bằng Playwright, bấm qua board bằng `data-testid`, rồi chấm bằng `scripts/g2/evidence.mjs`. Script cần GUI và không nằm trong `pnpm test`.

```bash
node scripts/g2/run-g2.mjs --ide vscode|antigravity [--mock] [--ide-path <exe>] [--vsix <file> | --dev]
```

- Bắt buộc một trong `--vsix <file>` (cài VSIX vào thư mục extension tạm) hoặc `--dev` (nạp thẳng `packages/vscode`).
- `--ide-path`: đường dẫn file chạy của IDE, nếu không nằm ở chỗ cài mặc định.
- `--mock`: dùng agent mock và một `ORCHESTRA_HOME` tạm, không tốn hạn mức. Chấm nghiêm: thêm song song và vòng review→sửa. `--scenario g2-ide-budget` đặt ngân sách $0.015 để task dừng một lần và driver bấm `Resume`.
- Task dừng vì ngân sách: driver bấm `Resume` với hạn mức board điền sẵn, tối đa 2 lần mỗi lần chạy, ghi vào `budgetResumes` trong `run.json`. Dừng vì lý do khác, hoặc lần thứ 3, thì driver dừng và giữ nguyên trạng thái.
- Không có `--mock`: dùng agent thật (Claude, 9router) và `~/.orchestra` thật. **Tốn hạn mức, chỉ chạy khi người dùng cho phép.**
- Ảnh chụp và kết quả nằm ở `dist/g2-results/<ide>-<timestamp>/`.
- IDE chạy trên `--user-data-dir` và `--extensions-dir` tạm, không đụng profile của bạn.

G2 chỉ do người dùng xác nhận. Lần chạy `--mock` chỉ chứng minh phần tự động.

---

## 4. Phát hành

Quy trình phát hành do GitHub Actions và Release Please lo. Các workflow nằm ở `.github/workflows/`:

- `ci.yml`: typecheck, lint, test trên 3 hệ điều hành, cộng một job đóng gói VSIX `win32-x64`.
- `release-please.yml`: khi push lên `main`, Release Please mở hoặc cập nhật PR phát hành (cấu hình ở `release-please-config.json` và `.release-please-manifest.json`, một version chung cho cả repo). Khi PR được merge: tạo tag và GitHub Release, build 5 VSIX, upload VSIX, file core và `SHA256SUMS` lên Release, rồi publish lên Marketplace và Open VSX.
- Commit phải theo Conventional Commits (`feat(P2.5): ...`) để Release Please đọc được.
- Thiếu secret nào thì bước publish tương ứng bị bỏ qua kèm cảnh báo, không làm hỏng cả release.

Các workflow chưa từng chạy trên GitHub. Repo chưa có remote và chưa push gì.

### 4.1. Việc cần làm trước lần publish đầu tiên

1. **Đặt `publisher` thật.** `packages/vscode/package.json` hiện có `"publisher": "orchestra"`, một tên đặt tạm. Thay bằng ID publisher thật của bạn trên VS Code Marketplace.
2. **Tạo `VSCE_PAT`** (VS Code Marketplace):
   1. Vào https://dev.azure.com, đăng nhập bằng tài khoản Microsoft đã dùng để tạo publisher.
   2. User settings, **Personal access tokens**, **New Token**.
   3. Organization: **All accessible organizations**. Scopes: **Custom defined**, chọn **Marketplace**, quyền **Manage**.
   4. Sao chép token ngay, vì sẽ không xem lại được.
   5. Publisher phải được tạo trước ở https://marketplace.visualstudio.com/manage.
3. **Tạo `OVSX_PAT`** (Open VSX):
   1. Đăng nhập https://open-vsx.org bằng GitHub, ký Eclipse Publisher Agreement.
   2. Vào trang **Settings**, **Access Tokens**, **Generate New Token**.
   3. Tạo namespace trùng với `publisher`: `npx ovsx create-namespace <publisher> -p <OVSX_PAT>`.
4. **Thêm secret vào repo GitHub:** Settings, Secrets and variables, Actions, **New repository secret**, tạo `VSCE_PAT` và `OVSX_PAT`.
5. **Merge PR phát hành** do Release Please mở. Merge là hành động duy nhất kích hoạt publish.

Không lưu token vào repo, file `.env` hay tài liệu.
