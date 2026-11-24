# Hướng dẫn dùng Orchestra trong VS Code và Antigravity IDE

Extension `orchestra-vscode` mở board Orchestra ngay trong IDE. Extension tự khởi chạy core đi kèm, nên không cần cài core riêng.

Trạng thái: chưa có bản phát hành nào. Hiện chỉ cài được từ file VSIX tự build (§1).

---

## 1. Build và cài VSIX từ file

VSIX build cho đúng nền tảng của máy đang chạy lệnh, vì file core (SEA) là bản sao của chính Node đang chạy lệnh, không cross-compile được. Các nền tảng: `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`.

Build SEA cần **Node 25.9** (`node --build-sea`; Node 24 không có cờ này). `scripts/build-sea.mjs` dừng ngay với thông báo rõ nếu Node đang chạy không có `--build-sea`. Lint, typecheck và test vẫn chạy trên Node 24.

```bash
pnpm install
pnpm run package:vsix                       # nền tảng hiện tại
pnpm run package:vsix --target <target>     # target tường minh (CI dùng cách này); phải trùng máy đang chạy
```

`--target` khác nền tảng của máy thì script từ chối, vì core trong VSIX sẽ sai nền tảng. Có cờ `--allow-cross` để cố tình bỏ qua, nhưng CI không cần: mỗi target build trên runner riêng của nó.

Kết quả: `dist/vsix/orchestra-<version>-<target>.vsix`, khoảng 37 MB trên win32-x64 (core bên trong khoảng 96 MB khi chưa nén). Script chạy lần lượt: build web-ui (rồi kiểm bundle không có `new Function(` hay `eval(`, vì CSP của webview cấm), build SEA, build extension, chép core vào `packages/vscode/bin/`, rồi `vsce package`.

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
| `orchestra.corePath` | `""` | Đường dẫn tới file core tự chọn. Để trống thì dùng file đóng kèm VSIX (`<extension>/bin/orchestra-core(.exe)`). Dùng khi phát triển extension. **Chỉ đọc từ User settings.** |
| `orchestra.coreEnv` | `{}` | Biến môi trường thêm cho tiến trình core. Ví dụ `{ "ORCHESTRA_HOME": "D:/orchestra-data" }` để tách thư mục dữ liệu. **Chỉ đọc từ User settings.** |
| `orchestra.notifications` | `true` | Hiện thông báo native khi Orchestra cần bạn (quyền, duyệt kế hoạch, review, subtask lỗi). Xem phần 2.1. |

- `orchestra.corePath` và `orchestra.coreEnv` có `scope: machine`, và extension chỉ đọc giá trị trong User settings (`inspect(...).globalValue`). Giá trị trong `.vscode/settings.json` của repo bị bỏ qua, kèm một dòng cảnh báo trong log của extension host. Lý do: một repo clone về không được chọn file chạy, hay đặt `PATH`, `NODE_OPTIONS`, `CLAUDE_CODE_EXECUTABLE`, `ORCHESTRA_HOME` cho core. Trong Restricted Mode, hai setting này nằm trong `restrictedConfigurations`.
- `orchestra.corePath` trỏ tới file không tồn tại thì extension cảnh báo một lần rồi dùng core đóng kèm.
- Không tìm thấy core, hoặc không khởi chạy được (ví dụ `EACCES: permission denied, spawn …`), thì status bar hiện lỗi `Orchestra`, tooltip ghi đúng lỗi đó (hoặc các đường dẫn đã thử). Bấm vào đó để mở Settings ở mục `orchestra.corePath`.
- Lần đầu mở board, các lệnh đầu tiên của board chờ core khởi động xong rồi mới gửi, không còn lỗi "Not connected".
- Core chết giữa chừng thì status bar chuyển sang `Reconnecting...`, board hiện dải "Connecting to Orchestra core..." và extension khởi chạy lại core với thời gian chờ tăng dần (1 s, 2 s, 5 s, 10 s, 30 s). Kết nối lại được thì board tải lại task và agent. Hết 5 lần thì status bar báo lỗi; nút Retry trên board thử lại.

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
- Sự kiện phát lại (board xin core phát lại lịch sử, hoặc lệch seq) không sinh thông báo: extension bỏ sự kiện có `seq` đã thấy và sự kiện có `ts` trước lúc extension khởi động.
- Thông báo quyền ghi lệnh (`command`, hoặc `rawInput.command`) hay đường dẫn (`path`, hoặc `locations[0].path`) giống board và core; chỉ khi không có cả hai mới dùng tên công cụ. Mọi chuỗi do agent đặt (tiêu đề task, key subtask, công cụ, lệnh, đường dẫn) bị đổi `[`/`]` thành `(`/`)` để không tạo được link markdown, và cắt ở 200 ký tự.

### 2.2. Tạm dừng và tiếp tục task

- Thẻ task trên board (và đầu màn Result Review) có nút `Pause` khi task đang `planning`/`running`/`integrating`, và `Resume` khi task `paused`, kèm lý do dừng.
- Task vượt ngân sách thì core tự dừng nó và huỷ các run đang chạy. Board hiện `Budget exceeded: $5.88 of $5.00` và ô **New budget (USD)** điền sẵn `ceil(đã tiêu) + hạn mức` (ở đây $11). Sửa nếu muốn rồi bấm `Resume`: hạn mức mới phải lớn hơn số đã tiêu, nếu không nút bị khoá. Ngân sách token và thời gian làm giống vậy, theo đơn vị riêng.
- Ngân sách thời gian đếm từ lúc tạo task, và đồng hồ vẫn chạy khi task dừng. Vì vậy ô ngân sách thời gian điền sẵn và kiểm theo `max(current, số giây từ lúc tạo task tới bây giờ)`.
- Task bạn tự dừng thì `Resume` tiếp tục mà không đổi ngân sách.
- Board mở sau khi task đã dừng thì chưa biết lý do: `Resume` bị khoá, kèm dòng "Loading why the task paused…", trong lúc board xin core phát lại lịch sử (thử lại tối đa 3 lần). Phát lại xong mà vẫn không có thông tin thì `Resume` mở, không gửi ngân sách.
- Khi task dừng vì ngân sách, extension báo `Orchestra: "<title>" paused: budget exceeded (...)` với nút `Open Board`. Việc tăng ngân sách chỉ làm trên board.

### 2.3. Claude Code

Agent `claude` dựng sẵn chạy Claude Code qua adapter `claude-agent-acp` nằm trong core. Adapter cần file chạy Claude Code. Core tìm theo thứ tự:

1. `CLAUDE_CODE_EXECUTABLE` nếu bạn đã đặt (env của agent trong config, env của máy, hoặc `orchestra.coreEnv`).
2. `claude` trên `PATH` (Windows chỉ nhận `claude.exe`).
3. Bản mới nhất trong extension Claude Code đã cài: `~/.vscode/extensions`, `~/.antigravity-ide/extensions`, `~/.antigravity/extensions` (`anthropic.claude-code-*/resources/native-binary/`).
4. Bản đã tải trước đó: `<ORCHESTRA_HOME>/adapters/claude-agent-sdk-<platform>-<version>/` (mặc định `~/.orchestra/adapters`).

Core ghi vào log file đã chọn và nguồn của nó (`env`, `PATH`, `vscode-ext`, `cache`, `download`).

Không tìm thấy gì thì core tải bản Claude Code ghim theo lockfile **một lần** (khoảng 100 MB, kiểm hash sha512 của lockfile) vào `~/.orchestra/adapters`:

- Health check (`agents.list`, màn Agent lúc mở, scheduler) **không bao giờ** bắt đầu tải. Agent báo `ready: false`, `Claude Code will be downloaded on first use (~100 MB)`, nhưng vẫn được chọn cho run.
- Việc tải bắt đầu khi một run thật sự khởi chạy agent `claude` (run đó chờ tải xong nên bắt đầu trễ), hoặc khi bạn kiểm agent đó (nút Kiểm tra ở màn Agent, lệnh `Orchestra: Check Agents Health`).
- Tải chạy nền. Màn Agent thấy `Downloading Claude Code… NN%` (tối đa mỗi 5 % một lần), rồi kết quả kiểm thật khi xong, hoặc lỗi. 60 giây không nhận được byte nào thì huỷ.

Claude Code phải được đăng nhập. Nếu không có lệnh `claude`, đăng nhập bằng extension Claude Code cho VS Code, hoặc đặt `CLAUDE_CODE_EXECUTABLE` tới một bản Claude Code đã đăng nhập.

### 2.4. Kết nối trợ lý chat

Lệnh **Orchestra: Connect with Chat Assistants** (`orchestra.connectChatHosts`) cho trợ lý chat dùng Orchestra trong repo này qua MCP server `orchestra`. Từ P3, việc ghi file do core làm (RPC `chatHosts.preview`/`chatHosts.apply`), nên plugin IntelliJ ghi ra đúng cùng nội dung (§4 của `usage-intellij.md`).

1. Chọn trợ lý trong danh sách: Claude Code, Codex và GitHub Copilot trong VS Code được chọn sẵn; GitHub Copilot trong JetBrains IDEs thì tự chọn nếu nhóm bạn có người dùng IntelliJ.
2. Extension mở một diff cho mỗi file sẽ đổi (file chưa có thì so với trang trống).
3. Hộp xác nhận liệt kê các file. Bạn xác nhận thì core mới ghi.

| Trợ lý | File (phạm vi project) |
|---|---|
| Claude Code | `.mcp.json` (mục `orchestra` trong `mcpServers`), `CLAUDE.md` |
| Codex | `AGENTS.md` (chỉ đoạn hướng dẫn) |
| GitHub Copilot trong VS Code | `.github/copilot-instructions.md`; MCP server do extension tự đăng ký |
| GitHub Copilot trong JetBrains | `.mcp.json`, `.github/copilot-instructions.md` |

- Mục MCP luôn là lệnh trần `{"command": "orchestra", "args": ["mcp"]}`, để commit được cho cả nhóm. Đoạn hướng dẫn nằm giữa `<!-- orchestra:begin -->` và `<!-- orchestra:end -->`. Phần còn lại của file giữ nguyên.
- Nếu một file bị sửa giữa lúc xem diff và lúc xác nhận, hoặc `.mcp.json` hỏng, core từ chối và không ghi file nào.
- Core cài shim `orchestra` (bản sao của file core, kèm `orchestra.version`) vào `%LOCALAPPDATA%\Orchestra\bin` trên Windows, `~/.orchestra/bin` nơi khác. Thư mục này chưa có trong `PATH` thì hộp xác nhận nhắc bạn thêm vào.
- **Orchestra: Disconnect Chat Assistants** (`orchestra.disconnectChatHosts`) xoá đúng đoạn `orchestra:begin/end` và mục `orchestra` trong `.mcp.json`, cũng qua bước xem diff.
- Copilot trong VS Code dùng MCP server mà extension đăng ký. Server đó chạy thẳng file core (cùng file `orchestra.corePath` hay core đóng kèm, cùng `orchestra.coreEnv`), không qua shim.
- Nếu repo đang dùng một core cũ hơn extension (ví dụ IDE khác đã khởi chạy core bản cũ), lệnh báo `Orchestra core vX is older than this extension…` thay vì lỗi `-32601`. Đóng các IDE khác trên repo đó, hoặc chờ core cũ tự tắt, rồi mở lại board để khởi chạy core mới.

### 2.5. Xem tiến độ task

- **Thẻ task trên board** có một thanh năm bước: Plan, Duyệt, Implement, Tích hợp, Kết quả. Bước hiện tại được tô; task `paused` hiện bước nó đã dừng ở, task `failed` hiện bước nó hỏng ở (tô màu lỗi).
- Mỗi subtask có một dòng trạng thái kèm **việc cuối cùng**: tool call mới nhất (tiêu đề và đường dẫn đầu tiên, ví dụ `Edit src/allocate.ts`) hoặc dòng đầu của câu trả lời mới nhất của agent. Lúc lập kế hoạch hay tích hợp (chưa có subtask, hoặc run không thuộc subtask nào) thẻ có một dòng ở cấp task, ví dụ `claude đang lập kế hoạch`. Dòng này đúng ngay khi mở lại IDE (core tính sẵn trong `task.list`) rồi cập nhật trực tiếp.
- **Bấm vào thẻ** (ngoài các nút trên thẻ) mở **màn chi tiết task**. Màn Hoạt động cũ không còn; nút Stop run nằm trong khối subtask.
- Màn chi tiết có: nút quay lại board; trạng thái, nhánh, chi phí so với ngân sách, thời gian chạy, thanh bước; nút Pause/Resume/Chạy tiếp/Cancel (Cancel hỏi xác nhận vì task đã huỷ không chạy tiếp được); lý do khi task `paused` hay `failed`.
  - Mỗi subtask một khối: ai implement, ai review, lượt sửa thứ mấy, và log hoạt động theo từng run (tool call kèm trạng thái, tin nhắn của agent, suy nghĩ gập sẵn, kế hoạch nội bộ của agent, quyền đã hỏi và ai trả lời, lần đổi model), kết quả review, nút Retry/Skip/Reassign/Stop run. Quyền đang chờ có nút **Answer** mở hộp duyệt quyền.
  - Khối **Lập kế hoạch** (log của planner), gập lại thành **Kế hoạch đã duyệt** (subtask, file dự kiến, lệnh verify, ai duyệt) khi task qua bước Plan; khối **Tích hợp** (verify xanh hay đỏ, lệnh hỏng và log của nó, số lượt `integrate_fix`).
- Màn chi tiết chỉ tải sự kiện của riêng task đó (`task.events`), không phát lại cả lịch sử repo.
- Core cũ hơn extension (không có `task.events`/`progress`): board vẫn hiện thẻ theo trạng thái, màn chi tiết dùng `task.get` và mỗi run chỉ hiện câu trả lời cuối kèm dòng "This core does not keep run logs…". Core cũ cũng không báo `failedFrom`, nên không có nút Chạy tiếp.

### 2.6. Chạy tiếp task đã hỏng

Task `failed` có nút **Chạy tiếp** ngay trên thẻ (kèm lý do hỏng) và trên màn chi tiết. Chạy tiếp đưa **cùng task** về trạng thái ngay trước lúc hỏng: không làm lại từ đầu, không tạo task mới, không đổi tên nhánh, không bắt duyệt lại kế hoạch. Subtask đã `merged` giữ nguyên; subtask bị task hỏng kéo theo (đang chạy dở, hoặc hỏng vì repo chính bị sửa) chạy tiếp từ commit cuối trong nhánh của nó. Subtask `failed`/`blocked` vì lý do của chính nó vẫn chờ bạn Retry hoặc Skip.

Nếu không cần quyết định gì, Chạy tiếp chạy luôn. Hộp thoại chỉ mở khi cần:

| Tình huống | Hộp thoại |
|---|---|
| Task có model đã ghim (từ lúc tạo task hay lần Chạy tiếp trước) | Bước đầu tiên **Pinned models**: mỗi loại run đang ghim một dòng (loại, agent / model) với lựa chọn **Keep** (mặc định) hoặc **Unpin (use default)**. Bấm Chạy tiếp ở bước này gửi `clearModels` cho các dòng chọn bỏ ghim; các bước dưới đi tiếp như cũ. Vì vậy task có ghim luôn mở hộp thoại khi Chạy tiếp, để bạn có dịp bỏ ghim. Bỏ ghim `plan` rồi chọn model ở bước planner thì ghim mới thay ghim cũ. Core cũ (trước P5) bỏ qua `clearModels` nên task chạy tiếp với ghim cũ |
| Task hỏng lúc lập kế hoạch | Chọn agent lập kế hoạch lại (mặc định planner cũ), có thể chọn model |
| `main_repo_modified` (repo chính bị sửa trong lúc task chạy) | Hiện lý do và danh sách file đã đổi (hoặc "không liệt kê được"), rồi nút **Take the main repo and continue**: Chạy tiếp lấy repo chính hiện tại làm mốc mới. Core từ chối nếu thiếu xác nhận này |
| Đã chạm trần ngân sách | Ô nâng giới hạn, như khi Resume sau pause (tiền đã tiêu vẫn tính) |
| Thiếu nhánh cần dùng | Liệt kê các nhánh không còn; task không chạy tiếp được |

Chạy tiếp từ trợ lý chat: tool MCP `orchestra_control` có `action: continue` (xem `usage-mcp.md`).

### 2.7. Chọn agent và model

- **Tạo task:** ô **Planner Agent** chọn agent lập kế hoạch (agent khoẻ có vai trò planner) và model của nó; model chọn ở đây là ghim cho run lập kế hoạch. Phần **Advanced** (gập sẵn, chỉ hiện khi agent có danh sách model) ghim agent và model cho các loại run còn lại: implement, review, fix, fix tích hợp. Để mặc định thì Orchestra tự chọn; ghim phải có model.
- **Duyệt kế hoạch:** dưới bảng subtask có **Model forecast** (core cung cấp `plan.forecast`): mỗi subtask có độ phức tạp, tier, model dự kiến và nguồn (ghim của task, kế hoạch, cấu hình, tự động, mặc định). Core cũ không có thì không hiện gì.
- **Agent:** mỗi agent liệt kê model kèm tier và, nếu model đang bị cho nghỉ, giờ hết cooldown. agy chưa được kiểm hiện `unknown` ("health not checked yet") cho tới khi bạn bấm Kiểm tra.
- **Màn chi tiết:** lần core đổi model hiện trong log ("Model A → B (lý do)").
- **Bỏ ghim:** model đã ghim khi tạo task bỏ được ở bước **Pinned models** của hộp thoại Chạy tiếp (§2.6), hoặc từ trợ lý chat bằng `clearModels` (xem `usage-mcp.md`).

### 2.8. Thêm agent headless làm reviewer

CLI không có ACP thêm được bằng cấu hình, không sửa code (FR-13, P5). Agent headless **chỉ làm reviewer chỉ đọc**: mỗi lượt core chạy CLI một lần trong worktree của subtask, đọc câu trả lời từ output rồi lấy kết quả `review.v1` như với reviewer khác. Khai trong `~/.orchestra/config.json` (hoặc `.orchestra/orchestra.config.json` của repo, lúc đó phải duyệt tin cậy như mọi agent do repo khai):

```json
"agents": {
  "gem": {
    "transport": "headless",
    "command": "gemini",
    "args": ["-p", "{prompt}", "--output-format", "stream-json"],
    "output": "stream-json",
    "answerPath": "response",
    "healthArgs": ["--version"],
    "idleTimeoutSec": 120,
    "hardTimeoutSec": 900
  }
},
"roles": { "reviewers": ["claude", "codex", "gem"] }
```

Đối số trên chỉ để minh hoạ; xem `--help` của CLI bạn dùng. Chưa có lần chạy nào với CLI thật.

| Trường | Mặc định | Ý nghĩa |
|---|---|---|
| `command`, `args`, `env` | — | Lệnh và đối số. `{prompt}` trong `args` được thay bằng prompt; `{promptFile}` bằng đường dẫn file tạm chứa prompt; không có cả hai thì prompt đi vào stdin |
| `output` | `stream-json` | `text` (cả stdout là câu trả lời), `json` (một JSON), `stream-json` (mỗi dòng một JSON) |
| `answerPath` | `result` | Đường dẫn chấm (`a.b.c`) tới câu trả lời cuối trong JSON; bỏ qua với `text` |
| `healthArgs` | không có | Đối số khi bấm Check Health, **thay** `args` (ví dụ `["--version"]`). Không có thì chỉ kiểm lệnh có tồn tại. Kiểm tra không bao giờ gửi prompt |
| `roles` | `["reviewer"]` (chỉ khi bỏ trống) | Chỉ `reviewer` được nhận; `planner`/`implementer` bị bỏ, màn Agent ghi chú "headless agents only review; ignored roles: …". Chỉ liệt kê `planner`/`implementer` thì agent không còn vai trò nào, không dùng được (ghi chú đó nói lý do). Chọn nó làm planner (`plannerAgent`, `roles.planner`) bị core từ chối |
| `idleTimeoutSec`, `hardTimeoutSec` | `limits.runIdleTimeoutSec` (300), `limits.runHardTimeoutSec` (1800) | Không có output quá `idleTimeoutSec` giây, hoặc tổng quá `hardTimeoutSec` giây thì core giết cả cây tiến trình và run lỗi |

Để agent được chọn làm reviewer, **phải** liệt kê nó trong `roles.reviewers` (ví dụ trên): mặc định là `["claude", "codex"]` và danh sách bạn khai thay hẳn mặc định, nên giữ `claude`/`codex` nếu vẫn muốn dùng chúng. Reviewer vẫn phải khác agent đã implement subtask khi `orchestration.requireDifferentReviewer` bật (mặc định). Các điều cần biết:

- **Rủi ro chỉ đọc.** CLI headless không hỏi quyền, nên core không chặn được giữa chừng. Sau mỗi run review core hoàn tác mọi file CLI sửa hay commit trong worktree (không hoàn tác được thì run `failed`), nên thay đổi đó không bao giờ vào nhánh. Nhưng lệnh mà CLI tự chạy **ngoài worktree** (ghi file ở nơi khác, gọi mạng) thì core không thấy. Hãy bật chế độ chỉ đọc hoặc sandbox của chính CLI trong `args` nếu nó có.
- **Độ dài prompt (mọi hệ điều hành):** lệnh không chạy qua shell nên không có vấn đề trích dẫn, nhưng đối số bị giới hạn độ dài dòng lệnh (Windows 32.767 ký tự, Linux 128 KiB mỗi đối số), và lượt hỏi lại gửi prompt đầu cộng câu trả lời trước. Prompt review dài dễ vượt: ưu tiên stdin (bỏ `{prompt}`) hoặc `{promptFile}`.
- **Mã thoát khác 0 là lỗi**, kể cả khi CLI đã in câu trả lời: run `failed` kèm mã thoát và dòng stderr cuối. Mã thoát 0 mà không tìm thấy câu trả lời (`json`/`stream-json`, hoặc câu trả lời rỗng) cũng là lỗi (`HeadlessNoAnswerError`), thông điệp nêu `output`, `answerPath` và dòng stderr cuối để bạn sửa cấu hình.
- Lượt hỏi lại khi review thiếu kết quả gửi lại prompt đầu cùng câu trả lời trước, vì CLI không nhớ hội thoại.
- Agent headless không báo token hay chi phí, nên ngân sách task không tính phần của nó. Nó không có danh sách model, không ghim model được, và chỉ hiện ở lựa chọn của run review; màn Agent ghi "headless".
- `subtask.retry`/`subtask.reassign` với agent không có vai trò implementer bị từ chối.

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

- `ci.yml`: chỉ chạy cho pull request (push lên `main` không chạy lại CI). Typecheck, lint, test trên 3 hệ điều hành (Node 24), cộng một job đóng gói VSIX `win32-x64` (Node 25.9.0, vì cần `node --build-sea`).
- `release-please.yml`: mỗi lần push lên `main` (commit từ PR đã merge hay commit đẩy thẳng đều chạy), Release Please mở hoặc cập nhật PR phát hành (cấu hình ở `release-please-config.json` và `.release-please-manifest.json`, một version chung cho cả repo). Khi PR được merge: tạo tag và GitHub Release, build 5 VSIX, upload VSIX, file core và `SHA256SUMS` lên Release, rồi kích hoạt `publish.yml` cho tag vừa tạo.
- `publish.yml`: publish các VSIX đã đính kèm Release lên Marketplace và Open VSX, không build lại. Chỉ có trigger `workflow_dispatch` với input `tag` (bắt buộc, ví dụ `v0.1.0`), `marketplace` và `openvsx` (mặc định `true`). Release Please tự gọi nó bằng `gh workflow run` sau job `upload`; muốn publish riêng (ví dụ publish lại một release cũ, hoặc chỉ Marketplace) thì vào Actions, **publish**, **Run workflow**, nhập tag, hoặc chạy `gh workflow run publish.yml -f tag=v0.1.0 -f openvsx=false`. Workflow tải `*.vsix` và `SHA256SUMS` của Release, dừng nếu số VSIX khác số dòng VSIX trong `SHA256SUMS` hoặc checksum không khớp.
- Commit đẩy thẳng lên `main` (không qua PR) không chạy `ci.yml`, nhưng vẫn chạy `release-please.yml`.
- Commit phải theo Conventional Commits (`feat(P2.5): ...`) để Release Please đọc được.
- Mọi action được ghim bằng commit SHA đầy đủ, tag version ghi ở comment cuối dòng. Job build 5 VSIX dùng Node 25.9.0.
- Job publish của `publish.yml` checkout đúng tag, `pnpm install --frozen-lockfile`, rồi chạy bản đã khoá trong lockfile: `pnpm --filter orchestra-vscode exec vsce publish` và `pnpm exec ovsx publish` (cả hai `--skip-duplicate`, nên chạy lại không lỗi).
- Marketplace publish bằng OIDC (trusted publishing): `vsce publish --oidc`, không lưu token nào. Chỉ job publish của `publish.yml` có `permissions: id-token: write`; job `publish` của `release-please.yml` chỉ có `actions: write` để kích hoạt nó. Bước này chỉ chạy khi biến repo `VSCE_OIDC` bằng `true`; chưa đặt thì một bước khác in cảnh báo và bỏ qua, vì chưa cấu hình trusted publishing thì bước đổi token thất bại và làm hỏng cả release.
- Open VSX chưa có OIDC nên vẫn dùng secret `OVSX_PAT`, chỉ nằm trong `env` của đúng bước đó. Thiếu `OVSX_PAT` thì bước bị bỏ qua kèm cảnh báo.
- Version của core (`CORE_VERSION` trong `packages/core/src/index.ts`) và của extension (`CLIENT_VERSION` trong `packages/vscode/src/core-manager.ts`) có chú thích `x-release-please-version`, nên Release Please nâng chúng cùng `package.json`.

Repo đã push lên `kuon-bui/orchestra-ext`. Lần chạy CI đầu tiên (run 44232311048, HEAD `13374d5`) lộ hai lỗi, đã sửa ở P2.18: job đóng gói chạy Node 24 không có `--build-sea`, và một test đường dẫn chỉ đúng trên Windows. Release Please chưa chạy tới bước phát hành.

### 4.1. Việc cần làm trước lần publish đầu tiên

1. **Đặt `publisher` thật.** `packages/vscode/package.json` hiện có `"publisher": "orchestra"`, một tên đặt tạm. Thay bằng ID publisher thật của bạn trên VS Code Marketplace.
2. **Cấu hình OIDC trusted publishing** cho VS Code Marketplace (không cần PAT):
   1. Tạo publisher trước ở https://marketplace.visualstudio.com/manage (nếu chưa có).
   2. Trong trang quản lý publisher đó, cấu hình trusted publishing cho repository `kuon-bui/orchestra-ext`, workflow `.github/workflows/publish.yml`. Cả đường tự động lẫn chạy tay đều là `workflow_dispatch` của file này, nên chỉ cần một cấu hình.
   3. Đây là tính năng preview (`vsce` gọi API `7.2-preview.1`, chỉ hỗ trợ GitHub Actions): kiểm lại tài liệu Marketplace hiện hành để biết đúng các trường cần điền.
   4. Sau đó đặt biến repo `VSCE_OIDC=true`: Settings, Secrets and variables, Actions, tab **Variables**, **New repository variable**. Chưa đặt biến này thì bước publish Marketplace bị bỏ qua kèm cảnh báo.
3. **Tạo `OVSX_PAT`** (Open VSX, chưa có OIDC nên vẫn dùng PAT):
   1. Đăng nhập https://open-vsx.org bằng GitHub, ký Eclipse Publisher Agreement.
   2. Vào trang **Settings**, **Access Tokens**, **Generate New Token**.
   3. Tạo namespace trùng với `publisher`: `npx ovsx create-namespace <publisher> -p <OVSX_PAT>`.
4. **Thêm secret vào repo GitHub:** Settings, Secrets and variables, Actions, **New repository secret**, tạo `OVSX_PAT`. Biến `VSCE_OIDC` ở bước 2 là biến, không phải secret.
5. **Cho phép Release Please mở PR:** Settings, Actions, General, bật **Allow GitHub Actions to create and approve pull requests**. Không bật thì Release Please không mở được PR phát hành.
6. **Merge PR phát hành** do Release Please mở. Merge là cách tự động duy nhất kích hoạt publish; ngoài ra có thể chạy tay `publish.yml` cho một tag đã có Release.

Các bước trên có thể đã đổi: kiểm lại tài liệu hiện hành của `vsce` (https://code.visualstudio.com/api/working-with-extensions/publishing-extension) và `ovsx` (https://github.com/eclipse/openvsx/wiki/Publishing-Extensions) trước khi làm.

Không lưu token vào repo, file `.env` hay tài liệu.
