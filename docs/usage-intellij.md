# Hướng dẫn dùng Orchestra trong IntelliJ IDEA và các IDE JetBrains

Plugin Orchestra mở board Orchestra trong một tool window của IDE JetBrains. Board là cùng web-ui với VS Code, và hai IDE mở cùng một repo dùng chung một core, nên thấy cùng một bảng task.

Trạng thái: plugin không lên JetBrains Marketplace (bản 1.0 dành cho chính người dùng, nên việc này đã bỏ khỏi roadmap ở P4). Cài từ file zip tự build (§1), hoặc từ GitHub Release.

Yêu cầu:

- IDE nền IntelliJ bản 2026.1 trở lên (build 261): IntelliJ IDEA, PyCharm, WebStorm, GoLand, DataGrip…
- IDE chạy với JCEF (trình duyệt nhúng). Bản IDE tải từ JetBrains có sẵn JCEF.

## 1. Cài plugin từ file zip

Build zip từ repo:

```
pnpm install
pnpm run package:intellij
```

Lệnh build web-ui rồi chạy `gradlew buildPlugin` trong `intellij/`. Kết quả nằm ở `intellij/build/distributions/orchestra-intellij-<version>.zip`. Gradle tự tải JDK 21 và bản IntelliJ dùng để build trong lần chạy đầu.

Zip build như vậy là **bản dev**: nó không có bảng checksum của core, nên không tự tải core (§2). Bản trong GitHub Release thì có bảng này.

Cài vào IDE: **Settings | Plugins | ⚙ | Install Plugin from Disk…**, chọn file zip, rồi khởi động lại IDE.

## 2. Core

### Core được tìm thế nào

Khi cần core, plugin tìm theo thứ tự:

1. **Core path** trong **Settings | Tools | Orchestra**, nếu file đó có thật.
2. Core đã tải cho đúng phiên bản plugin: `<ORCHESTRA_HOME hoặc ~/.orchestra>/core/<version>/orchestra-core-<target>` (`.exe` trên Windows). `<target>` là một trong `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`.
3. Bản phát hành có bảng checksum cho máy này: tải core (xem dưới).
4. Còn lại, plugin báo "Set the Orchestra core path in Settings | Tools | Orchestra".

Bản phát hành tải core ở lần chạy đầu:

- Plugin chỉ tải đúng một file cho máy đang dùng, từ GitHub Release cùng phiên bản. Việc tải có thanh tiến độ và nút **Cancel**.
- File được ghi tạm cạnh chỗ đích, rồi kiểm kích thước và SHA-256 theo bảng **nhúng trong plugin**, không theo checksum tải từ mạng. Khớp mới được đưa vào chỗ.
- Lỗi hoặc huỷ thì file tạm bị xoá, và core cũ (nếu có) giữ nguyên. Khi lỗi, plugin hiện thông báo có nút **Retry** và **Open Settings**.

Plugin khởi chạy core ở chế độ `serve` cho repo đang mở, hoặc nối vào core đã chạy qua `.orchestra/core.lock`. Vì vậy IDE nào mở repo trước thì khởi chạy core, IDE kia nối vào. Đóng IDE không giết core.

Khi gửi `hello`, plugin báo `clientKind: ide` và `clientName` là tên đầy đủ của IDE (ví dụ `IntelliJ IDEA`). Core ghi tên này cho task tạo ra, câu hỏi quyền đã trả lời, kế hoạch đã duyệt và quyết định review.

### Setting

**Settings | Tools | Orchestra** (setting cấp ứng dụng, không theo project):

| Setting | Ý nghĩa |
|---|---|
| Core path | Đường dẫn tới file core tự chọn. Để trống thì dùng core đã tải cho phiên bản plugin này. |
| Core environment | Biến môi trường thêm cho tiến trình core, mỗi dòng một `KEY=VALUE`. Ví dụ `ORCHESTRA_HOME=D:\orchestra-data`. |
| Show notifications | Hiện thông báo khi Orchestra cần bạn (mặc định bật). |

Setting không theo project vì cùng lý do với VS Code (§2 của `usage-vscode.md`): một repo clone về không được chọn file chạy hay biến môi trường cho core.

### Bản dev: tự đặt đường dẫn core

Bản dev không tải core. Build core SEA rồi trỏ setting vào nó:

```
pnpm run build:sea
```

Đặt **Core path** là `<repo>/dist/sea/orchestra-core.exe` (Windows) hoặc `<repo>/dist/sea/orchestra-core`.

Muốn chạy thử plugin từ mã nguồn trong một sandbox IDE: `pnpm run build:web`, rồi `cd intellij && ./gradlew runIde --args=<repo>`. Thêm `-PjcefDebugPort=9222` để xem board qua Chrome DevTools Protocol. Sandbox đọc setting ở `intellij/.intellijPlatform/sandbox/…/config_runIde/options/orchestra.xml`.

## 3. Board, action và thông báo

- Tool window **Orchestra** chứa board. Nếu IDE chạy không có JCEF, tool window hướng dẫn bật nó: **Help | Find Action | Choose Boot Java Runtime for the IDE**, chọn runtime có JCEF, rồi khởi động lại IDE.
- Menu **Tools | Orchestra**: **Open Board**, **New Task**, **New Task from Selection**, **Check Agents**, **Connect Chat Assistants…**, **Disconnect Chat Assistants…**. **New Task from Selection** cũng có trong menu chuột phải của editor (**Orchestra**). Nó mở form tạo task với mô tả điền sẵn: `<path>:<dòng>`, dòng trống, rồi đoạn code đã chọn, giống VS Code.
- Thanh trạng thái hiện `Orchestra`, `Orchestra: N agents` khi có agent đang chạy, hoặc trạng thái kết nối (`Starting...`, `Reconnecting...`, `core error`). Bấm vào đó để mở board.
- **View Diff** trên board mở trình xem diff của IntelliJ, với syntax highlight theo tên file. File mới thêm hoặc đã xoá thì phía không có file hiện rỗng.
- Theme của board theo theme IDE và đổi theo khi bạn đổi theme.
- Thông báo (balloon nhóm `Orchestra`) theo cùng luật với VS Code (§2.1 của `usage-vscode.md`): câu hỏi quyền có nút trả lời, kế hoạch chờ duyệt có **Approve Plan**, và đều có **Open Board**. Không hiện khi IDE đang focus và board đang hiển thị.
- Core chết giữa chừng thì plugin khởi chạy lại với thời gian chờ tăng dần, và board hiện dải "Connecting to Orchestra core..." cho tới khi nối lại được.
- **Tiến độ task, Chạy tiếp, chọn agent và model** (P4) là phần của web-ui dùng chung, nên board trong IntelliJ giống hệt VS Code, không cần thêm gì ở plugin (mô tả đầy đủ ở §2.5–2.7 của `usage-vscode.md`):
  - Thẻ task có thanh bước (Plan, Duyệt, Implement, Tích hợp, Kết quả) và dòng việc cuối cùng của từng subtask. Bấm thẻ mở màn chi tiết task với log hoạt động từng subtask, kế hoạch đã duyệt, review và tích hợp. Màn Hoạt động cũ không còn.
  - Task `failed` có nút **Chạy tiếp** trên thẻ và màn chi tiết. Sau `main_repo_modified` hộp thoại hiện danh sách file đã đổi và bắt xác nhận trước khi chạy tiếp. Task có model đã ghim thì hộp thoại mở đầu bằng bước **Pinned models** (P5): mỗi loại run ghim một dòng, chọn **Keep** hoặc **Unpin (use default)**.
  - Form tạo task có ô chọn planner và phần **Advanced** để ghim model; bước duyệt kế hoạch hiện dự kiến model; màn Agent hiện model, tier và cooldown.
  - Thông báo balloon chưa có nút Chạy tiếp: mở board để làm.
  - Agent headless (P5, CLI không có ACP, chỉ làm reviewer chỉ đọc) khai trong `~/.orchestra/config.json` như mô tả ở §2.8 của `usage-vscode.md`; plugin không cần gì thêm, màn Agent hiện "headless".

## 4. Kết nối trợ lý chat

**Tools | Orchestra | Connect Chat Assistants…** cho trợ lý chat dùng Orchestra trong repo này qua MCP server `orchestra`. VS Code có lệnh tương ứng (§2.4 của `usage-vscode.md`); cả hai dùng cùng RPC của core, nên ghi ra cùng nội dung.

1. Chọn trợ lý: Claude Code, Codex, GitHub Copilot trong VS Code, GitHub Copilot trong JetBrains IDEs.
2. Plugin hiện diff của từng file sẽ đổi. Bạn xác nhận thì core mới ghi.
3. Core ghi ở phạm vi project (để commit cho cả nhóm):

| Trợ lý | File |
|---|---|
| Claude Code | `.mcp.json` (mục `orchestra` trong `mcpServers`), `CLAUDE.md` |
| Codex | `AGENTS.md` (chỉ đoạn hướng dẫn) |
| GitHub Copilot trong VS Code | `.github/copilot-instructions.md`; extension VS Code tự đăng ký MCP server |
| GitHub Copilot trong JetBrains | `.mcp.json` ở gốc repo, `.github/copilot-instructions.md` |

- Mục MCP luôn là lệnh trần `{"command": "orchestra", "args": ["mcp"]}`, không bao giờ là đường dẫn của máy bạn. Copilot cho JetBrains đọc `.mcp.json` ở gốc repo từ plugin bản 1.19.0.
- Đoạn hướng dẫn nằm giữa `<!-- orchestra:begin -->` và `<!-- orchestra:end -->`. Phần còn lại của file giữ nguyên.
- Nếu một file bị sửa giữa lúc xem trước và lúc xác nhận, hoặc `.mcp.json` hỏng, core từ chối và không ghi file nào.
- Codex không có cấu hình MCP theo project ở đây. Muốn Codex gọi được Orchestra, thêm mục `orchestra` vào `~/.codex/config.toml` của bạn (mẫu ở §11 của `spec.md`).

Để trợ lý chạy được lệnh `orchestra`, core cài một **shim**: bản sao của file core, kèm file `orchestra.version` bên cạnh.

- Windows: `%LOCALAPPDATA%\Orchestra\bin\orchestra.exe`. Nơi khác: `~/.orchestra/bin/orchestra`.
- Thư mục shim không có trong `PATH` thì hộp xác nhận và thông báo nhắc thêm nó vào `PATH`.
- Core bản phát hành (SEA) làm mới shim đã có mỗi lần khởi động, nếu shim đó cũ hơn. Core cũ hơn không bao giờ ghi đè shim mới hơn.

**Disconnect Chat Assistants…** xoá đúng đoạn `orchestra:begin/end` và mục `orchestra` trong `.mcp.json`, cũng qua bước xem diff.

## 5. agy (Antigravity CLI)

Core có sẵn agent `agy`, chạy `agy acp` qua ACP. Không cần khai báo trong `~/.orchestra/config.json`.

- Core tìm `agy.exe` (Windows) hoặc `agy` trên `PATH`, rồi `~/.gemini/bin/agy(.exe)` mà bộ cài đặt dùng. Không thấy thì màn Agent báo agy chưa cài.
- Đăng nhập: chạy `agy` tương tác một lần.
- Core không bao giờ chọn mode `auto` của agy, và không bao giờ chạy agy với `--dangerously-skip-permissions`. Mọi run, kể cả run chỉ đọc (lập kế hoạch, review), dùng mode `default` (từ P4.7; trước đó run chỉ đọc dùng `plan`, làm agy rối vì mode đó chèn `/plan` vào prompt). Việc chặn ghi trong run chỉ đọc do `PermissionBroker` của core làm. Agy hỏi quyền trước khi chạy lệnh hay sửa file, và bạn trả lời trên board.
- agy không có trong `roles.implementers`/`roles.reviewers` mặc định. Thêm nó vào `roles` của config, hoặc ghi `preferredAgent: "agy"` cho subtask trong mô tả task.
- **Chi phí:** agy không báo token hay chi phí USD về core. Ngân sách task (`taskBudgetUsd`…) vì vậy không tính phần agy tiêu, và thống kê chi phí của agy luôn trống.
- Khi agy review mà một lệnh bị policy chỉ đọc từ chối, agy hay kết thúc lượt mà không ghi verdict. Core khi đó nhắc agy một lần trong cùng session, để nó ghi review từ những gì đã đọc.
- Health check của agy mở một session `agy acp` thật, nên có thể để lại một cuộc hội thoại trong tài khoản Antigravity của bạn. Từ P4.7 core chỉ kiểm agy tự động khi agy được cần (có trong `roles`, là planner, có trong `models.*.agent`, hoặc được giao cho subtask của task đang chạy); ngoài ra màn Agent hiện `unknown` ("health not checked yet") cho tới khi bạn bấm Kiểm tra.
- Nếu tài khoản Antigravity bị hạn chế, mọi lượt của agy kết thúc ngay với thông báo của dịch vụ và không có kết quả. Từ P4.6 core nhận ra thông báo đó (lượt không có tool call và câu trả lời khớp mẫu như "service has been disabled"): run kết thúc với lỗi `unavailable` (`service_message: …`), health của agy chuyển `unhealthy` kèm câu đó, và subtask được giao cho agent khác thay vì hỏng ở `invalid_report`.

## 6. Chạy G3 tự động

`scripts/g3/run-g3.mjs` mở IntelliJ sandbox và VS Code trên cùng một repo mẫu và một core, rồi làm trọn vòng G3 bằng cách bấm qua board (`data-testid`):

1. Tạo task trong IntelliJ, mode `step`.
2. Duyệt kế hoạch trong VS Code.
3. Trả lời mọi câu hỏi quyền bằng "Allow once" trong IntelliJ.
4. Theo dõi board VS Code tự cập nhật mà không tải lại.
5. Mở diff trong IntelliJ, rồi bấm `keep_branch` trong IntelliJ.

Sau đó script chấm bằng `scripts/g3/evidence.mjs`. Script cần GUI và không nằm trong `pnpm test`.

```
pnpm run build:web && pnpm run build:sea && pnpm run build:vscode
node scripts/g3/run-g3.mjs --mock     # agent mock, ORCHESTRA_HOME tạm
node scripts/g3/run-g3.mjs            # agent thật: agy và 9router, dùng ~/.orchestra thật
```

- `--mock` dùng hai mock agent tên `9router` và `agy` (kịch bản `e2e/fixtures/scenarios/g3-ide`), không tốn gì.
- Chạy thật dùng agy và 9router (agent đối tác `G3_PARTNER` trong `e2e/helpers/g3-task.ts`), tốn hạn mức của bạn.
- **Trong lúc chạy, đừng bấm gì trong hai IDE**, kể cả thông báo: câu hỏi quyền phải được trả lời trong IntelliJ.
- IntelliJ chạy qua `gradlew runIdeForG3` trong một sandbox tạm, đã tắt các hộp thoại lần đầu: tin cậy project, tour, mở README.
- Kết quả, ảnh chụp và `run.json` nằm trong `dist/g3-results/<mock|real>-<thời điểm>/`.
- Thành công thì script đóng hai IDE và core. Hỏng thì để nguyên mọi thứ và in lệnh dọn. Không file nào bị xoá.

Chấm lại một lần chạy:

```
node scripts/g3/evidence.mjs <repo> --intellij-name "IntelliJ IDEA" --vscode-name "Visual Studio Code" --idea-log <idea.log> --run-json <run.json>
```
