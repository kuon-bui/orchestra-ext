# Orchestra – Đặc tả kiến trúc hệ thống điều phối đa AI agent trong IDE
2026-10-16 · kuon

## 1. Tổng quan
Orchestra là một extension cho VS Code, Antigravity IDE và IntelliJ: người dùng giao một task một lần, nhiều coding agent (Claude Code, Codex CLI, Antigravity CLI) cùng lập kế hoạch, thực thi và review chéo, rồi người dùng duyệt diff trước khi merge. Mọi logic nằm trong một lõi dùng chung; mỗi IDE chỉ là một lớp vỏ mỏng.

### Mục tiêu

- Một nơi giao task duy nhất trong IDE, không phải chuyển qua lại giữa các CLI.

- Agent phối hợp thật sự: chia việc, làm song song, review chéo, gộp kết quả, chứ không chỉ chạy cạnh nhau.

- Thêm agent mới chỉ cần cấu hình (nếu agent hỗ trợ ACP) hoặc một adapter nhỏ.

- Người dùng luôn nắm quyền: duyệt thao tác nhạy cảm và duyệt diff cuối trước khi merge.

### Phạm vi bản 1.0
Chạy cục bộ trên máy người dùng, một người dùng, một repo git mỗi workspace. Hỗ trợ ba agent: Claude Code, Codex CLI và Antigravity CLI đều qua ACP (agy có `agy acp` từ P3). CLI khác không có ACP thêm được bằng cấu hình `transport: "headless"` làm reviewer chỉ đọc (P5, mục 5). Chạy trên macOS, Linux và Windows.

### Ngoài phạm vi
Chạy agent trên cloud hoặc máy từ xa; nhiều người cùng thao tác một task; tự merge vào nhánh chính mà không qua duyệt; quản lý API key hoặc thanh toán thay cho agent (mỗi CLI dùng đăng nhập riêng của người dùng).

### Thuật ngữ

| Thuật ngữ | Nghĩa |
|---|---|
| Task | Yêu cầu người dùng giao, ví dụ "thêm đăng nhập bằng Google" |
| Subtask | Đơn vị việc do planner tạo ra, giao cho đúng một agent |
| Agent | Một coding agent bên ngoài chạy như tiến trình con của core |
| Role | Vai trò trong luồng: planner, implementer, reviewer, integrator |
| Run | Một lần agent thực hiện một việc (lập kế hoạch, làm subtask, review) |
| Worktree | Thư mục git worktree riêng cho mỗi subtask, tránh agent giẫm lên nhau |
| Core | Tiến trình `orchestra-core` chứa toàn bộ logic điều phối |
| Client | Lớp vỏ IDE: extension VS Code (dùng cho cả Antigravity) và plugin IntelliJ |
| ACP | Agent Client Protocol: JSON-RPC qua stdio giữa client và coding agent |
| Nhánh tích hợp | Nhánh `orchestra/<task-id>` gộp kết quả các subtask để người dùng duyệt |

## 2. Yêu cầu
Bản 1.0 cần đủ 9 yêu cầu P0 để một task đi trọn vòng từ lúc giao đến lúc merge; P1 và P2 làm sau khi luồng chính ổn định.

### Yêu cầu chức năng

| Mã | Yêu cầu | Ưu tiên |
|---|---|---|
| FR-01 | Tạo task từ panel IDE: mô tả, phạm vi thư mục, chế độ chạy (tự động hoặc duyệt từng bước) | P0 |
| FR-02 | Planner sinh kế hoạch JSON (subtask, phụ thuộc, vùng file, tiêu chí hoàn thành); người dùng sửa và duyệt trước khi chạy | P0 |
| FR-03 | Giao subtask cho agent theo vai trò; chạy song song subtask độc lập, giới hạn số agent đồng thời | P0 |
| FR-04 | Mỗi subtask chạy trong git worktree và nhánh riêng | P0 |
| FR-05 | Review chéo: một agent khác chấm diff theo schema cố định; tối đa N vòng sửa | P0 |
| FR-06 | Hiển thị trực tiếp tin nhắn, tool call và lệnh terminal của từng agent | P0 |
| FR-07 | Chuyển yêu cầu xin quyền của agent lên IDE để người dùng duyệt theo chính sách | P0 |
| FR-08 | Gộp nhánh subtask vào nhánh tích hợp và chạy lệnh kiểm thử đã cấu hình | P0 |
| FR-09 | Hiển thị diff tổng trong diff viewer gốc của IDE; người dùng chấp nhận, từ chối hoặc yêu cầu sửa kèm góp ý | P0 |
| FR-10 | Hủy, tạm dừng, tiếp tục task; khôi phục sau khi IDE hoặc core khởi động lại; chạy tiếp một task đã `failed` từ chỗ nó hỏng (P4), không làm lại từ đầu, không tạo task mới, không đổi tên nhánh, không duyệt lại kế hoạch | P1 |
| FR-11 | Theo dõi token và chi phí theo agent và task (khi agent có báo cáo), cảnh báo khi vượt ngân sách | P1 |
| FR-12 | Lưu lịch sử task và transcript; xuất báo cáo Markdown (phần xuất để sau 1.0) | P1 |
| FR-13 | Thêm agent tùy chỉnh bằng cấu hình, không sửa code. ACP: `transport: "acp"` (từ P1). Headless (P5): CLI không có ACP chạy làm reviewer chỉ đọc qua `transport: "headless"` (mục 5, HeadlessAdapter); headless làm planner hay implementer để sau | P1 |
| FR-14 | Chế độ "hỏi cả nhóm": cùng một câu hỏi gửi nhiều agent và so sánh câu trả lời (để sau 1.0) | P2 |
| FR-15 | MCP server orchestra-mcp với bộ tool ở mục 11, dùng được từ Claude Code, Codex và Copilot | P1 |
| FR-16 | Lệnh "Kết nối với trợ lý chat": ghi cấu hình MCP và đoạn hướng dẫn cho từng trợ lý, gỡ được | P1 |
| FR-17 | Chat participant @orchestra cho Copilot trên VS Code (/new, /status, /watch, /plan, /review) | P2 |

### Yêu cầu phi chức năng

| Thuộc tính | Yêu cầu đo được |
|---|---|
| Hiệu năng | Core sẵn sàng dưới 2 s; sự kiện từ agent tới UI dưới 200 ms; UI mượt với 5 agent stream cùng lúc |
| Độ tin cậy | Trạng thái ghi vào SQLite trước khi phát sự kiện; core crash không mất task; agent treo bị dừng sau timeout |
| Bảo mật | Core chỉ giao tiếp qua stdio hoặc localhost có token; không lưu credential của agent; mặc định hỏi trước lệnh nguy hiểm |
| Nền tảng | macOS arm64/x64, Linux x64/arm64, Windows x64; VS Code và Antigravity IDE bản hiện hành; IntelliJ 2026.1 trở lên |
| Mở rộng | Thêm agent bằng cấu hình; thêm IDE bằng client mới nói cùng giao thức với core |
| Quan sát | Log JSON có cấu trúc; transcript đầy đủ cho mỗi run |
| Ngôn ngữ | Giao diện tiếng Việt và tiếng Anh |

## 3. Kiến trúc tổng thể
Hệ thống có ba lớp: client IDE mỏng, một tiến trình core chứa toàn bộ logic, và các agent chạy như tiến trình con của core. Client nói với core bằng JSON-RPC qua WebSocket localhost; core nói với agent bằng ACP hoặc chế độ headless. Trợ lý chat (Claude Code, Codex, Copilot) là thêm một loại client, kết nối qua orchestra-mcp (mục 11).

_[Sơ đồ: kiến trúc Orchestra · 3 loại client, 12 module core, 3 agent]_

Client và agent không bao giờ nói chuyện trực tiếp với nhau: mọi thứ đi qua core, và mọi thay đổi code nằm trong worktree cho đến khi người dùng duyệt.

### Nguyên tắc thiết kế

- Core là nguồn sự thật duy nhất; client không giữ trạng thái nghiệp vụ, chỉ hiển thị và gửi lệnh.

- Một client cho mỗi họ IDE: VS Code và Antigravity IDE dùng chung một gói extension.

- Giao diện viết một lần bằng React, nhúng vào Webview (VS Code) và JCEF (IntelliJ).

- Mọi thay đổi của agent nằm trong worktree; repo chính chỉ thay đổi khi người dùng duyệt merge.

- Agent là hộp đen thay thế được: core chỉ biết interface `AgentAdapter`.

### Vòng đời tiến trình
Mỗi repo có đúng một core. Khi client cần core, nó đọc `.orchestra/core.lock` (cổng WebSocket, token, PID); nếu PID còn sống thì kết nối, nếu không thì khởi chạy core mới. Nhờ vậy VS Code và IntelliJ mở cùng repo sẽ thấy cùng một bảng task.
Core tự tắt sau 10 phút không có client kết nối và không có task đang chạy. Task đang chạy vẫn tiếp tục khi đóng IDE.

### Cấu trúc monorepo

```
orchestra/
├─ packages/
│  ├─ protocol/           # Kiểu TypeScript + JSON Schema: API client↔core, plan, review
│  ├─ core/               # orchestra-core
│  │  └─ src/
│  │     ├─ orchestrator/  # planner, scheduler, review loop, integrator
│  │     ├─ agents/        # AgentAdapter, acp/, headless/, registry
│  │     ├─ workspace/     # git worktree, merge, chạy test
│  │     ├─ store/         # SQLite, migration, event log
│  │     ├─ rpc/           # máy chủ JSON-RPC qua WebSocket
│  │     └─ policy/        # quyền, ngân sách, timeout
│  ├─ web-ui/             # React app dùng chung cho mọi IDE
│  ├─ vscode/             # extension VS Code + Antigravity IDE
│  └─ mock-agent/         # agent ACP giả lập phục vụ kiểm thử
├─ intellij/              # plugin IntelliJ (Kotlin, Gradle)
└─ e2e/                   # kịch bản kiểm thử đầu-cuối
```

### Công nghệ

| Thành phần | Công nghệ | Lý do chọn |
|---|---|---|
| Core | Node.js LTS, TypeScript | Cùng ngôn ngữ với extension VS Code; có SDK ACP chính thức trên npm |
| Kết nối agent | `@agentclientprotocol/sdk` | Không tự viết lớp JSON-RPC cho ACP |
| Lưu trữ | SQLite qua `node:sqlite` | Nhúng sẵn trong Node, không phải đóng gói module native |
| Client ↔ core | JSON-RPC 2.0 qua WebSocket (`ws`) | Nhiều client cùng lúc, dễ debug bằng công cụ có sẵn |
| Git | CLI `git` (cần bản hỗ trợ `merge-tree --write-tree`) | Worktree và kiểm tra xung đột không cần đụng thư mục làm việc |
| Web UI | React, Vite, Zustand | Chạy giống nhau trong Webview và JCEF |
| Client VS Code | VS Code Extension API, esbuild | Một gói cho cả VS Code và Antigravity IDE |
| Client IntelliJ | Kotlin, IntelliJ Platform Gradle Plugin, JCEF | Tool Window nhúng lại Web UI |
| Đóng gói core | esbuild + Node Single Executable Application | IntelliJ chạy được core kể cả khi máy không cài Node |

## 4. Lõi điều phối (orchestra-core)
Core gồm 12 module, mỗi module một trách nhiệm; chỉ `TaskService` được đổi trạng thái task, các module khác gửi sự kiện cho nó.

| Module | Trách nhiệm | Phụ thuộc |
|---|---|---|
| `RpcServer` | Nhận lệnh từ client, xác thực token, phát notification (mục 9) | `TaskService`, `EventStore` |
| `TaskService` | Tạo, sửa, hủy task; giữ máy trạng thái task và subtask (mục 7) | `EventStore` |
| `Planner` | Chạy agent vai trò planner, kiểm JSON kế hoạch theo schema, thử lại khi sai định dạng | `RunManager`, `ContextBuilder` |
| `Scheduler` | Xếp subtask theo đồ thị phụ thuộc, chọn agent theo vai trò và tải, giới hạn số run đồng thời | `AgentRegistry`, `RunManager` |
| `AgentRegistry` | Đọc cấu hình agent, kiểm tra CLI đã cài và đã đăng nhập, tạo adapter (mục 5) | Cấu hình |
| `RunManager` | Chạy một run: mở session agent, gửi prompt, thu sự kiện, áp timeout, đóng session | Adapter, `PermissionBroker` |
| `ContextBuilder` | Ghép ngữ cảnh cho mỗi run: task, kế hoạch, subtask, kết quả subtask phụ thuộc, góp ý review | `EventStore` |
| `WorkspaceManager` | Tạo và dọn worktree, commit kết quả run, tính diff, kiểm xung đột bằng `git merge-tree` | Git CLI |
| `ReviewEngine` | Chọn reviewer khác implementer, dựng prompt review, phân tích kết luận, quyết định vòng sửa | `RunManager`, `WorkspaceManager` |
| `Integrator` | Gộp nhánh subtask vào nhánh tích hợp, chạy lệnh kiểm thử, giao agent sửa khi lỗi | `WorkspaceManager`, `RunManager` |
| `PermissionBroker` | Nhận yêu cầu xin quyền từ agent, áp chính sách, hỏi người dùng khi cần (mục 13) | `RpcServer` |
| `BudgetTracker` | Cộng dồn token và chi phí theo run, task, agent; dừng task khi vượt ngân sách | `EventStore` |

### Ngữ cảnh chung cho agent
Các agent không chia sẻ bộ nhớ, nên trước mỗi run core ghi file `ORCHESTRA_TASK.md` vào gốc worktree và loại nó khỏi git qua `.git/info/exclude`. File gồm: mô tả task, toàn bộ kế hoạch, subtask hiện tại và tiêu chí hoàn thành, vùng file được phép sửa, tóm tắt kết quả của subtask phụ thuộc, và góp ý review của vòng trước.
Prompt gửi cho agent ngắn gọn, luôn bắt đầu bằng: đọc `ORCHESTRA_TASK.md`, chỉ sửa trong vùng được giao, kết thúc bằng báo cáo theo định dạng quy định ở mục 8.

### Mô hình đồng thời
Core chạy trên một event loop Node. Mỗi task có một khóa async riêng cho chuyển trạng thái; các run chạy song song vì agent là tiến trình con. Mọi thay đổi trạng thái được ghi vào SQLite trong một giao dịch trước khi phát notification cho client.

## 5. Lớp agent adapter
Core chỉ làm việc với interface `AgentAdapter`; hai cài đặt `AcpAdapter` và `HeadlessAdapter` che mọi khác biệt giữa các CLI. Mỗi run dùng một tiến trình agent riêng, nên một agent lỗi không kéo theo run khác.

### Interface

```
interface AgentAdapter {
  readonly id: string;                        // "claude" | "codex" | "agy" | tùy chỉnh
  readonly capabilities: AgentCapabilities;   // loadSession, permissions, usage, streaming
  healthCheck(): Promise<HealthStatus>;       // đã cài, đã đăng nhập, phiên bản
  startSession(opts: SessionOptions): Promise<AgentSession>;
}

interface SessionOptions {
  cwd: string;                      // đường dẫn tuyệt đối tới worktree
  mode: "read_only" | "edit" | "full";
  mcpServers?: McpServerConfig[];
  model?: string;
}

interface AgentSession {
  readonly sessionId: string;
  prompt(input: PromptInput, signal: AbortSignal): AsyncIterable<AgentEvent>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

type AgentEvent =
  | { kind: "message"; channel: "answer" | "thought"; text: string }
  | { kind: "tool_call"; id: string; title: string; status: "pending" | "running" | "done" | "failed"; paths?: string[] }
  | { kind: "file_edit"; path: string; diff?: string }
  | { kind: "terminal"; command: string; output?: string; exitCode?: number }
  | { kind: "plan"; entries: { content: string; status: string }[] }
  | { kind: "permission_request"; id: string; tool: string; detail: unknown; options: PermissionOption[] }
  | { kind: "usage"; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { kind: "done"; stopReason: "end_turn" | "cancelled" | "max_tokens" | "refusal" | "error"; finalText: string };
```

### AcpAdapter
Core đóng vai client ACP: khởi chạy agent làm tiến trình con và nói JSON-RPC 2.0 qua stdio. Bản 1.0 hỗ trợ ACP v1; ACP v2 còn là bản nháp và đổi một số method, nên mọi chi tiết giao thức nằm gọn trong adapter.

| ACP | Chiều | Orchestra xử lý |
|---|---|---|
| `initialize` | Core → agent | Một lần mỗi tiến trình; lưu phiên bản giao thức và capabilities |
| `authenticate` | Core → agent | Chỉ khi agent yêu cầu; thất bại thì báo client "agent chưa đăng nhập" |
| `session/new` | Core → agent | Truyền `cwd` là worktree (đường dẫn tuyệt đối) và danh sách MCP server |
| `session/load` | Core → agent | Dùng cho vòng sửa sau review nếu agent hỗ trợ; nếu không thì mở session mới |
| `session/prompt` | Core → agent | Gửi prompt; phản hồi chứa stop reason → sự kiện `done` |
| `session/update` | Agent → core | Ánh xạ sang `message`, `tool_call`, `plan`, `file_edit` |
| `session/request_permission` | Agent → core | Chuyển cho `PermissionBroker`, trả lại lựa chọn |
| `fs/read_text_file`, `fs/write_text_file` | Agent → core | Core tự phục vụ, chặn mọi đường dẫn ngoài worktree |
| `terminal/*` | Agent → core | Core chạy lệnh trong worktree theo chính sách, stream output về client |
| `session/cancel` | Core → agent | Gửi khi người dùng hủy hoặc hết timeout |

### HeadlessAdapter
**Cập nhật P5 (2026-11-21):** `HeadlessAdapter` (`packages/core/src/agents/headless/`) đã có, và FR-13 xong cho agent headless **chỉ làm reviewer chỉ đọc** (người dùng chốt). agy vẫn chạy qua ACP (`agy acp`, P3) và không có agent headless nào trong cấu hình mặc định. Thiết kế đầy đủ: `docs/superpowers/specs/2026-11-21-p5-design.md` §4.

Dành cho CLI chưa có ACP: khai `transport: "headless"` trong `agents.<id>` là đủ, không sửa code. `startSession` không spawn gì; mỗi `prompt()` chạy CLI **một lần** với `cwd` là worktree (env của core cộng `env` của agent), chờ nó thoát rồi lấy câu trả lời. Không có tiến trình sống giữa hai lượt và `capabilities.loadSession` là `false`, nên vòng sửa sau review không bao giờ resume.

- **Cách đọc output** (`output`, mặc định `stream-json`): `text` lấy cả stdout làm câu trả lời; `json` parse cả stdout (không parse được thì lấy khối JSON cuối) và lấy chuỗi ở `answerPath`; `stream-json` đọc từng dòng JSON, dòng nào có chuỗi ở `answerPath` thì giá trị đó là câu trả lời (dòng sau cùng thắng), dòng không parse được bị bỏ qua. `answerPath` là đường dẫn chấm (`a.b.c`), mặc định `result`. Câu trả lời rỗng coi như không có câu trả lời. Parser nằm riêng ở `output-parser.ts` và có bộ mẫu output vì định dạng có thể đổi theo phiên bản CLI.
- **Cách gửi prompt**, theo thứ tự: một phần tử `args` chứa `{prompt}` thì thay bằng prompt; chứa `{promptFile}` thì core ghi prompt ra một file tạm **ngoài worktree** (thư mục `orchestra-prompt-*` trong `os.tmpdir()`), thay bằng đường dẫn tuyệt đối và xoá file khi lượt xong; không có cả hai thì prompt đi vào stdin rồi stdin đóng. Nên dùng stdin hoặc `{promptFile}` trên mọi hệ điều hành: lệnh không chạy qua shell nên không có vấn đề trích dẫn, nhưng đối số bị giới hạn độ dài dòng lệnh (Windows 32.767 ký tự, Linux 128 KiB mỗi đối số), và lượt hỏi lại (prompt đầu cộng câu trả lời trước) dễ vượt.
- **Sự kiện:** chỉ một `message` mang câu trả lời cuối (khi có) rồi `done`. Không có `tool_call`, `usage` hay `permission_request`; stdout từng dòng đi vào transcript.
- **Lỗi:** mã thoát khác 0 thì run `failed` với lỗi mang mã thoát và dòng stderr cuối (kể cả khi CLI đã in câu trả lời: một số CLI thoát 1 khi có cảnh báo, và lỗi thì không bị nuốt thành review rỗng); mã thoát 0 mà `json`/`stream-json` không có câu trả lời thì `HeadlessNoAnswerError` (thông điệp nêu `output`, `answerPath` và dòng stderr cuối). stdout giữ tối đa 16 MiB mỗi lượt, quá thì giết tiến trình và lỗi.
- **Hai mốc thời gian:** không có byte stdout/stderr nào quá `idleTimeoutSec`, hoặc tổng quá `hardTimeoutSec` (mặc định `limits.runIdleTimeoutSec` và `limits.runHardTimeoutSec`) thì giết cả cây tiến trình và run lỗi `RunTimeoutError`. Hủy hoặc đóng session cũng giết cả cây. Phương án dự phòng nếu một CLI thật treo khi không có terminal là chạy nó trong pseudo-terminal (`node-pty`), để sau.
- **Lượt hỏi lại** (khi review thiếu `review.v1`): CLI headless không nhớ hội thoại, nên tiến trình mới nhận prompt đầu, câu trả lời trước của agent và prompt hỏi lại, phân cách rõ. Prompt đầu luôn được gửi lại; lượt trước không có câu trả lời thì ghi `(no answer)`.
- **Chi phí:** agent headless không báo token hay tiền, ngân sách task không tính phần của nó (như agy).
- **Vai trò:** `roles` mặc định là `["reviewer"]` và vai trò duy nhất được nhận là `reviewer`. `planner`/`implementer` trong cấu hình bị bỏ, kèm ghi chú trong `hint` của health ("headless agents only review; ignored roles: …"); không báo lỗi cấu hình, để một dòng sai không làm hỏng cả workspace. Nếu `roles` chỉ liệt kê `planner`/`implementer` thì agent không còn vai trò nào (không dùng được, `hint` của health nói lý do); `["reviewer"]` là mặc định chỉ khi bỏ trống `roles`. Agent cũng phải có trong `roles.reviewers` thì scheduler mới chọn nó làm reviewer (xem ví dụ dưới). `subtask.retry {agentId}` và `subtask.reassign` từ chối (`InvalidParams`) agent không có vai trò `implementer`; `task.create` và `task.continue` từ chối (`InvalidParams`) `plannerAgent` không có vai trò `planner`, và agent chọn qua `roles.planner` mà thiếu vai trò đó thì planner làm task `failed` với lý do đọc được.
- **Health:** lệnh không tìm thấy (`PATH`, hoặc đường dẫn tuyệt đối không có) là `unhealthy` kèm hướng dẫn cài CLI hoặc sửa `command`. Có `healthArgs` thì chạy lệnh với **chính các đối số đó** (chúng thay `args`, không nối thêm) trong giới hạn của health check: mã thoát 0 là `healthy` (dòng stdout đầu là `version`), khác 0 hoặc quá hạn là `unhealthy` kèm dòng stderr cuối. Không có `healthArgs` thì tìm thấy lệnh là `healthy`. `authenticated` luôn `unknown`. Health **không bao giờ** gửi prompt, vì kiểm health không được tốn hạn mức hay tạo hội thoại (bài học agy, P4.7).
- **Chỉ đọc:** run review dùng mode `read_only`, nhưng CLI headless không hỏi quyền nên core không chặn được giữa chừng. Lớp chặn là `keepReadOnly` sau run (áp cho mọi reviewer): mọi file reviewer sửa hay commit trong worktree bị hoàn tác, không hoàn tác được thì run `failed`, nên thay đổi đó không bao giờ tới bước sửa hay merge. Lệnh mà CLI tự chạy **ngoài worktree** thì core không thấy; hãy bật chế độ chỉ đọc hoặc sandbox của chính CLI trong `args`.
- **Tin cậy:** `command`/`args`/`env` của agent headless khai ở lớp repo đi qua cùng cơ chế duyệt tin cậy với agent ACP (mục 13).

Ví dụ minh hoạ (đối số của từng CLI khác nhau; `{prompt}` có thể bỏ để prompt đi vào stdin):

```json
"gem": {
  "transport": "headless",
  "command": "gemini",
  "args": ["-p", "{prompt}", "--output-format", "stream-json"],
  "output": "stream-json",
  "answerPath": "response",
  "healthArgs": ["--version"],
  "roles": ["reviewer"],
  "idleTimeoutSec": 120,
  "hardTimeoutSec": 900
}
```

Scheduler chỉ chọn reviewer trong `roles.reviewers`, mà mặc định là `["claude", "codex"]` (`DEFAULT_CONFIG`) và danh sách khai trong cấu hình **thay** hẳn danh sách mặc định. Muốn agent headless được dùng, liệt kê nó cùng các agent muốn giữ:

```json
"roles": { "reviewers": ["claude", "codex", "gem"] }
```

Chưa có lần chạy với CLI thật nào (tốn hạn mức, phải chọn CLI cùng người dùng); các test dùng một CLI giả (`packages/core/src/agents/headless/test-cli.mjs`, `e2e/fixtures/headless-reviewer.mjs`).

### Agent mặc định

| Agent | Kết nối | Lệnh khởi chạy | Vai trò mặc định | Điều kiện |
|---|---|---|---|---|
| `claude` | ACP | `@agentclientprotocol/claude-agent-acp` | planner, implementer, reviewer | Claude Code đã cài và đăng nhập |
| `codex` | ACP | `@zed-industries/codex-acp` | implementer, reviewer | Codex CLI đã cài và đăng nhập |
| `agy` | ACP | `agy acp` (`agy` trên PATH, hoặc `~/.gemini/bin/agy` của bộ cài) | implementer, reviewer; không có trong `roles` mặc định, chọn qua `roles` hoặc `preferredAgent` | Đã chạy `agy` tương tác một lần để đăng nhập |

agy được ánh xạ chế độ quyền sang mode của nó: mọi chế độ dùng `default` (hỏi trước khi sửa file và chạy lệnh). Run chỉ đọc không dùng mode `plan` từ P4.7: `plan` chèn `/plan` vào prompt làm agy rối, còn `PermissionBroker` vốn đã từ chối ghi trong lượt chỉ đọc. Lượt kết thúc không có tool call nào mà câu trả lời là thông báo của dịch vụ (ví dụ "This service has been disabled…") thì run kết thúc với lỗi `unavailable` (lý do `service_message: <dòng đầu>`): agy bị đánh dấu không sẵn sàng và subtask chuyển cho agent khác. Core không bao giờ chọn mode `auto` và không bao giờ chạy agy với `--dangerously-skip-permissions`. agy không báo token hay chi phí, nên ngân sách task không tính phần của agy.

Gói adapter ACP được cài sẵn kèm core với phiên bản cố định, không tải bằng `npx …@latest` lúc chạy, để hành vi ổn định và tránh gói bị chèn mã độc.

### Kiểm tra sức khỏe
Khi mở workspace, `AgentRegistry` kiểm tra từng agent: CLI có trong PATH, phiên bản, và với ACP thì gọi `initialize`. Agent không đạt sẽ hiện trạng thái "chưa sẵn sàng" kèm hướng dẫn cài đặt hoặc đăng nhập, và Scheduler không giao việc cho nó. Riêng `agy` (mỗi lần kiểm mở một session thật và để lại một cuộc hội thoại) chỉ được kiểm tự động khi nó được cần: có trong `roles`, là `plannerAgent`, có trong `models.*.agent` hoặc được giao cho một subtask của task đang chạy. Ngoài ra health của agy là `unknown` cho tới khi người dùng bấm Kiểm tra (`agents.check`). Agent headless (P5) chỉ kiểm lệnh có tồn tại hoặc chạy `healthArgs`, không bao giờ gửi prompt (xem HeadlessAdapter ở trên); scheduler chỉ chạy vòng kiểm health khi có agent mà vòng đó bao phủ (`AgentRegistry.needsProbe()`), nên agy không được cần không còn làm tick nào tốn các vòng kiểm vô ích.

## 6. Mô hình dữ liệu và lưu trữ
Trạng thái nằm trong một file SQLite cho mỗi repo, cộng một bảng `events` chỉ ghi thêm dùng để phát lại cho client và tra cứu lịch sử. ID dùng ULID để sắp xếp được theo thời gian.

### Vị trí lưu

| Đường dẫn | Nội dung | Commit vào git |
|---|---|---|
| `<repo>/.orchestra/orchestra.config.json` | Cấu hình dùng chung cho cả nhóm (mục 12) | Có |
| `<repo>/.orchestra/core.lock` | Cổng, token, PID của core đang chạy | Không |
| `~/.orchestra/repos/<hash>/orchestra.db` | Cơ sở dữ liệu SQLite | Không |
| `~/.orchestra/repos/<hash>/transcripts/` | Transcript đầy đủ của từng run (JSONL) | Không |
| `~/.orchestra/repos/<hash>/worktrees/<task>/<subtask>/` | Worktree của từng subtask | Không |

Worktree đặt ngoài repo để IDE không index và không theo dõi hàng nghìn file trùng lặp. `<hash>` là SHA-256 của đường dẫn tuyệt đối tới repo.

### Lược đồ

```
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,                 -- ULID
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  state TEXT NOT NULL,                 -- mục 7
  mode TEXT NOT NULL,                  -- auto | step
  base_commit TEXT NOT NULL,           -- commit gốc lúc tạo task
  integration_branch TEXT NOT NULL,    -- orchestra/<id>
  scope_json TEXT,                     -- thư mục được phép sửa
  budget_json TEXT,                    -- giới hạn token, chi phí, thời gian
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL,
  author_agent TEXT NOT NULL,
  body_json TEXT NOT NULL,             -- đúng schema plan.v1 (mục 8)
  status TEXT NOT NULL,                -- proposed | approved | superseded
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, version)
);

CREATE TABLE subtasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  key TEXT NOT NULL,                   -- "S1", "S2" theo kế hoạch
  title TEXT NOT NULL,
  spec_json TEXT NOT NULL,             -- mô tả, vùng file, tiêu chí hoàn thành
  state TEXT NOT NULL,                 -- mục 7
  assigned_agent TEXT,
  branch TEXT,                         -- orchestra/<task>/<key>
  worktree_path TEXT,
  review_round INTEGER NOT NULL DEFAULT 0,
  head_commit TEXT
);

CREATE TABLE subtask_deps (
  subtask_id TEXT NOT NULL REFERENCES subtasks(id),
  depends_on TEXT NOT NULL REFERENCES subtasks(id),
  PRIMARY KEY (subtask_id, depends_on)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  subtask_id TEXT REFERENCES subtasks(id),
  kind TEXT NOT NULL,                  -- plan | implement | review | fix | integrate_fix
  agent_id TEXT NOT NULL,
  session_id TEXT,
  pid INTEGER,                         -- PID tiến trình agent, dùng dọn tiến trình mồ côi
  state TEXT NOT NULL,                 -- queued | starting | running | succeeded | failed | cancelled | timed_out
  stop_reason TEXT,
  final_text TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  subtask_id TEXT NOT NULL REFERENCES subtasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  round INTEGER NOT NULL,
  verdict TEXT NOT NULL,               -- approve | request_changes | reject
  body_json TEXT NOT NULL              -- đúng schema review.v1 (mục 8)
);

CREATE TABLE permission_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  tool TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  decision TEXT,                       -- allow_once | allow_always | reject
  decided_by TEXT,                     -- policy | user | timeout
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  run_id TEXT,
  type TEXT NOT NULL,                  -- ví dụ subtask.state_changed, agent.event
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX idx_events_task ON events (task_id, seq);
```

### Quy tắc

- Chỉ `TaskService` ghi cột `state`; mọi lần ghi kèm một dòng `events` trong cùng giao dịch.

- `events.seq` là con trỏ đồng bộ: client kết nối lại gửi `sinceSeq` để nhận phần còn thiếu.

- Sự kiện stream chi tiết (từng đoạn văn bản của agent) ghi vào transcript JSONL; bảng `events` chỉ lưu sự kiện đã gộp để cơ sở dữ liệu gọn.

- Dữ liệu task đã đóng giữ 30 ngày mặc định, cấu hình được; worktree xóa ngay khi task đóng.

- Migration đánh số tuần tự, chạy tự động khi core khởi động, lưu phiên bản trong `PRAGMA user_version`.

## 7. Máy trạng thái
Task có 7 trạng thái chính và subtask có 7; người dùng chặn ở đúng hai điểm: duyệt kế hoạch và duyệt kết quả cuối. Mọi trạng thái chưa kết thúc đều có thể chuyển sang `paused`, `cancelled` hoặc `failed`. `failed` vẫn là trạng thái cuối với recovery, lịch dọn dữ liệu và CLI `run`; từ P4 chỉ `task.continue` đưa task ra khỏi nó (xem bên dưới).

_[Sơ đồ: máy trạng thái · task 7 trạng thái, subtask 7 trạng thái]_

Task chỉ rời `running` khi mọi subtask đã `merged`; lỗi kiểm thử tích hợp và yêu cầu sửa của người dùng đều đưa task quay lại running.

### Quy tắc chuyển trạng thái

- `planning` → `awaiting_plan_approval` khi kế hoạch qua kiểm tra schema và đồ thị phụ thuộc không có chu trình. Kế hoạch sai định dạng được yêu cầu lại tối đa 2 lần rồi chuyển `failed`. Ở chế độ `auto`, kế hoạch hợp lệ được duyệt tự động.

- Subtask `pending` → `ready` khi mọi subtask nó phụ thuộc đã `merged`; Scheduler chỉ lấy việc từ `ready`.

- `in_review` → `changes_requested` khi kết luận là `request_changes` và số vòng còn dưới `maxReviewRounds`. Hết số vòng hoặc kết luận `reject` thì subtask chuyển `blocked` chờ người dùng.

- `approved` → `merged` khi gộp vào nhánh tích hợp không xung đột. Có xung đột thì subtask quay lại `in_progress` với run loại `fix`, yêu cầu agent rebase lên nhánh tích hợp.

- Task `running` → `integrating` khi mọi subtask đã `merged` hoặc `skipped`. Lệnh kiểm thử thất bại thì tạo run `integrate_fix` và quay về `running`, tối đa `maxIntegrationFixes` lần.

- `awaiting_user_review`: chấp nhận → `completed`; yêu cầu sửa → planner tạo subtask mới từ góp ý và task quay về `running`; từ chối → `cancelled`.

- Vượt ngân sách chuyển task sang `paused` (không phải `failed`), để người dùng nâng ngân sách rồi chạy tiếp.

- Khi core khởi động lại, run đang `running` được đánh `failed` với lý do `core_restart`; subtask của nó quay về `ready` và chạy lại từ commit cuối trong worktree. Task kẹt ở `running` mà không có run nào sống cũng được `recover()` chạy tiếp khi core mở repo (e2e "core restart mid-task").

- **Chạy tiếp task `failed` (P4, FR-10).** `TaskService` ghi `failed_from` (và lý do) mỗi lần chuyển task sang `failed`; task hỏng khi đang `paused` ghi `pausedFrom`. Task `failed` cũ chưa có cột này thì lấy `from` của sự kiện `task.state_changed` cuối cùng có `to: failed`. RPC `task.continue` sửa theo lý do hỏng rồi chuyển `failed` về đúng `failedFrom` (`from: failed`, `reason: user continue`, kèm `failedReason` cũ và client đã bấm); cùng task, cùng nhánh, không duyệt lại kế hoạch. Việc sửa theo trạng thái đích:
  - `draft`/`planning`: xoá worktree và nhánh `…-plan`, chụp lại mốc repo chính, lập kế hoạch lại (có thể đổi `plannerAgent`/`models`).
  - `running`: chụp lại mốc, dựng lại worktree từ nhánh của subtask, đưa subtask bị task hỏng kéo theo về `ready` (`cancelled` vì `task failed`/`task ended`, `failed` vì `main_repo_modified`, hoặc kẹt ở `in_progress`/`in_review`; chỉ `task.continue` mở các đường này, bảng chuyển của subtask giữ nguyên). Subtask `merged`/`approved`/`skipped` giữ nguyên; subtask `failed`/`blocked` vì lý do của chính nó giữ nguyên để người dùng tự Retry/Skip.
  - `integrating`: chụp lại mốc, dựng lại worktree tích hợp, tích hợp lại.
  - `awaiting_plan_approval`/`awaiting_user_review`: chỉ chuyển trạng thái.
  Từ chối bằng `InvalidState` nếu một nhánh cần dùng không còn (kèm danh sách nhánh; core không tự làm lại phần đã mất). Lý do hỏng `main_repo_modified` cần `confirmMainRepo: true` sau khi người dùng đã thấy lý do và danh sách file đổi (core ghi danh sách này vào payload của sự kiện lúc phát hiện); chạy tiếp lấy trạng thái hiện tại của repo chính làm mốc mới. Tiền đã tiêu vẫn tính: chạm trần ngân sách thì cần `budget` mới.

## 8. Luồng điều phối và hợp đồng đầu ra
Một task đi qua 10 bước cố định; mọi trao đổi giữa các agent đi qua core dưới dạng JSON theo 3 schema `plan.v1`, `report.v1`, `review.v1`, không agent nào nói chuyện trực tiếp với agent khác.

### Các bước

- **Tạo task.** Core ghi `base_commit` = HEAD hiện tại và tạo nhánh tích hợp `orchestra/<task-id>` từ commit đó.

- **Lập kế hoạch.** Run `plan`, chế độ `read_only`, trong một worktree tại `base_commit`. Planner đọc code và ghi kế hoạch theo `plan.v1`.

- **Duyệt kế hoạch.** Client hiện kế hoạch dạng bảng sửa được; người dùng đổi agent, sửa tiêu chí, xóa hoặc thêm subtask rồi duyệt.

- **Thực thi.** Với mỗi subtask `ready`: tạo worktree từ đỉnh nhánh tích hợp (đã chứa kết quả các phụ thuộc), nhánh `orchestra/<task-id>/<key>`, ghi `ORCHESTRA_TASK.md`, chạy run `implement` chế độ `edit`. Xong run, core tự commit mọi thay đổi với thông điệp `[orchestra] <key>: <title> (<agent>)`.

- **Review chéo.** Run `review` bằng agent khác implementer, chế độ `read_only`, cùng worktree. Đầu vào: diff, tiêu chí hoàn thành, báo cáo `report.v1` của implementer.

- **Vòng sửa.** Kết luận `request_changes` tạo run `fix` cho chính implementer cũ, đầu vào là danh sách vấn đề của reviewer; sau đó quay lại bước 5.

- **Gộp subtask.** Subtask `approved` được kiểm xung đột bằng `git merge-tree --write-tree`, rồi gộp `--no-ff` vào nhánh tích hợp trong một worktree tích hợp riêng.

- **Tích hợp.** Khi mọi subtask đã gộp, core chạy các lệnh `verify` (build, test, lint). Lỗi thì tạo run `integrate_fix` cho agent có vai trò implementer.

- **Người dùng duyệt.** Client mở diff `base_commit..orchestra/<task-id>` trong diff viewer của IDE, kèm tóm tắt từng subtask và review. Người dùng chọn: gộp vào nhánh hiện tại, giữ nhánh để tự mở PR (mặc định, là nút chính trên màn hình duyệt; core không tự gộp), yêu cầu sửa, hoặc từ chối.

- **Dọn dẹp.** Xóa worktree; giữ các nhánh `orchestra/*` theo cấu hình `keepBranches`.

### Chọn agent

- Planner, implementer, reviewer lấy từ `roles` trong cấu hình; `preferredAgent` trong kế hoạch được tôn trọng nếu agent đó khỏe và có vai trò phù hợp.

- Reviewer bắt buộc khác implementer của cùng subtask; ưu tiên khác nhà cung cấp mô hình.

- Giữa nhiều implementer, Scheduler chọn agent đang có ít run nhất, tôn trọng `maxConcurrent` của từng agent.

### Cách agent trả kết quả
Agent ghi kết quả vào file `ORCHESTRA_RESULT.json` ở gốc worktree (loại khỏi git). Nếu không có file, core tìm khối JSON cuối cùng trong câu trả lời. Kết quả sai schema được trả lại agent kèm lỗi để sửa một lần; lần hai vẫn sai thì run `failed`.

### Schema `plan.v1`

```
{
  "$id": "orchestra/plan.v1",
  "type": "object",
  "required": ["summary", "subtasks"],
  "properties": {
    "summary": { "type": "string" },
    "assumptions": { "type": "array", "items": { "type": "string" } },
    "subtasks": {
      "type": "array", "minItems": 1, "maxItems": 12,
      "items": {
        "type": "object",
        "required": ["key", "title", "description", "paths", "acceptance", "dependsOn"],
        "properties": {
          "key": { "type": "string", "pattern": "^S[0-9]+$" },
          "title": { "type": "string", "maxLength": 120 },
          "description": { "type": "string" },
          "paths": { "type": "array", "items": { "type": "string" } },
          "acceptance": { "type": "array", "minItems": 1, "items": { "type": "string" } },
          "dependsOn": { "type": "array", "items": { "type": "string" } },
          "preferredAgent": { "type": "string" },
          "size": { "enum": ["S", "M", "L"] }
        }
      }
    },
    "verify": { "type": "array", "items": { "type": "string" } }
  }
}
```

Ngoài schema, core kiểm thêm: `key` không trùng, `dependsOn` trỏ tới key có thật, đồ thị không có chu trình. Hai subtask không phụ thuộc nhau mà có `paths` giao nhau sẽ bị đánh cờ; người dùng chọn thêm phụ thuộc hoặc chấp nhận rủi ro xung đột.

### Schema `report.v1` (implementer trả về)

```
{
  "$id": "orchestra/report.v1",
  "type": "object",
  "required": ["status", "summary", "changedFiles"],
  "properties": {
    "status": { "enum": ["done", "partial", "blocked"] },
    "summary": { "type": "string" },
    "changedFiles": { "type": "array", "items": { "type": "string" } },
    "testsRun": { "type": "array", "items": { "type": "string" } },
    "openQuestions": { "type": "array", "items": { "type": "string" } }
  }
}
```

### Schema `review.v1` (reviewer trả về)

```
{
  "$id": "orchestra/review.v1",
  "type": "object",
  "required": ["verdict", "summary", "issues", "acceptanceCheck"],
  "properties": {
    "verdict": { "enum": ["approve", "request_changes", "reject"] },
    "summary": { "type": "string" },
    "issues": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["severity", "message"],
        "properties": {
          "severity": { "enum": ["blocker", "major", "minor", "nit"] },
          "path": { "type": "string" },
          "line": { "type": "integer" },
          "message": { "type": "string" },
          "suggestion": { "type": "string" }
        }
      }
    },
    "acceptanceCheck": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["criterion", "met"],
        "properties": {
          "criterion": { "type": "string" },
          "met": { "type": "boolean" },
          "evidence": { "type": "string" }
        }
      }
    }
  }
}
```

Core không tin tuyệt đối vào `verdict`: nếu reviewer ghi `approve` nhưng còn vấn đề `blocker` hoặc `major`, hay có tiêu chí `met: false`, core xử lý như `request_changes`.

## 9. Giao thức Client ↔ Core
Client và core nói JSON-RPC 2.0 qua WebSocket tại `ws://127.0.0.1:<port>/rpc`, định nghĩa một lần trong gói `protocol` dưới dạng kiểu TypeScript và JSON Schema. Core chỉ phát một loại notification là `event`, nên client chỉ cần một bộ xử lý sự kiện.

### Kết nối
Lời gọi đầu tiên phải là `hello` kèm token đọc từ `core.lock`; sai token thì core đóng kết nối. `protocolVersion` là số nguyên, chỉ tăng khi có thay đổi phá vỡ tương thích; lệch phiên bản thì client đề nghị khởi động lại core.

### Method (client → core)

| Method | Tham số chính | Kết quả |
|---|---|---|
| `hello` | `token`, `clientName`, `clientVersion`, `protocolVersion`, `workspaceRoot` | `coreVersion`, `protocolVersion`, `capabilities` |
| `agents.list` | — | Danh sách agent: id, kiểu kết nối, vai trò, sức khỏe, phiên bản |
| `agents.check` | `agentId` | Trạng thái sức khỏe chi tiết |
| `task.create` | `title`, `description`, `mode`, `scope?`, `budget?`, `plannerAgent?` | `taskId` |
| `task.list` | `state?`, `limit?`, `cursor?` | `items`, `nextCursor`; mỗi task có thể kèm `progress` (bước hiện tại, run và việc cuối cùng của từng subtask), và `failedFrom`/`failedReason` khi `failed` |
| `task.get` | `taskId` | Task đầy đủ: kế hoạch, subtask, run, review |
| `task.pause` / `task.resume` / `task.cancel` | `taskId` | — |
| `task.continue` | `taskId`, `plannerAgent?`, `models?`, `clearModels?`, `budget?`, `confirmMainRepo?` | — ; chạy tiếp task `failed` (mục 7). `InvalidState` nếu task không `failed` hoặc không biết `failedFrom`, hoặc thiếu nhánh cần dùng (`missing_branches`, kèm danh sách nhánh); `InvalidParams` `confirm_main_repo` nếu lý do hỏng là `main_repo_modified` mà thiếu `confirmMainRepo: true` (kèm `changedFiles`, hoặc `changedFilesUnknown: true`); `budget_exceeded` nếu ngân sách đã chạm trần mà thiếu `budget` mới. `clearModels` (P5) là danh sách loại run (`plan`, `implement`, `review`, `fix`, `integrate_fix`) cần bỏ ghim model, xoá **trước** khi gộp `models`; `InvalidParams` nếu có tên không phải loại run hoặc một loại vừa có trong `clearModels` vừa được ghim lại bởi `models` (kể cả qua `all`). Engine kiểm trước mọi tác dụng phụ (dọn worktree, chụp mốc). Sự kiện `task.state_changed` của lần chạy tiếp có `clearedModels` (các loại thực sự bị bỏ ghim). Core cũ bỏ qua tham số này mà không báo lỗi |
| `task.events` | `taskId`, `afterSeq?`, `limit?` (mặc định 500, tối đa 2000) | `events`, `nextSeq` (`null` ở trang cuối): sự kiện của riêng task, theo `seq` tăng dần; màn chi tiết task dùng nó thay cho `events.subscribe {sinceSeq: 0}` |
| `plan.update` | `taskId`, `baseVersion`, `body` (plan.v1) | `version` mới |
| `plan.approve` | `taskId`, `version` | — |
| `subtask.retry` | `subtaskId`, `agentId?` | `runId`; `InvalidParams` (`data {agentId, role: "implementer"}`) nếu `agentId` là agent lạ hoặc không có vai trò `implementer` (P5: agent headless chỉ làm reviewer) |
| `subtask.reassign` | `subtaskId`, `agentId` | — ; `InvalidParams` với agent lạ hoặc không có vai trò `implementer`, như `subtask.retry` |
| `subtask.skip` | `subtaskId`, `reason` | — |
| `run.cancel` | `runId` | — |
| `permission.respond` | `requestId`, `optionId` | — |
| `review.decide` | `taskId`, `decision` (merge \| keep_branch \| request_changes \| reject), `feedback?`, `targetBranch?` | — |
| `diff.list` | `taskId`, `subtaskId?` | Danh sách file: `path`, `status`, `leftRef`, `rightRef` |
| `file.readAtRef` | `ref`, `path` | Nội dung file tại commit đó |
| `events.subscribe` | `taskId?`, `sinceSeq?` | `subscriptionId`; các sự kiện bị lỡ được gửi bù ngay |
| `transcript.get` | `runId`, `offset?`, `limit?` | Các dòng transcript |
| `config.get` / `config.reload` | — | Cấu hình đang hiệu lực, lỗi cấu hình nếu có |
| `ui.reveal` | `taskId`, `view?` (board \| plan \| timeline \| diff) | — ; core phát sự kiện `ui.reveal_requested` cho client IDE, không có client nào thì trả lỗi `NoIdeClient` |

### Notification `event` (core → client)

```
{
  "jsonrpc": "2.0",
  "method": "event",
  "params": {
    "seq": 1842,
    "taskId": "01JA6X2Q9K3M",
    "runId": "01JA6X4B7T1R",
    "type": "run.output",
    "ts": 1760601600000,
    "payload": { "kind": "tool_call", "id": "tc_7", "title": "Edit src/auth/google.ts", "status": "running" }
  }
}
```

| `type` | Khi nào phát |
|---|---|
| `task.created`, `task.state_changed` | Tạo task, mỗi lần task đổi trạng thái |
| `plan.proposed`, `plan.approved` | Planner xong; người dùng hoặc chế độ auto duyệt |
| `subtask.state_changed` | Mỗi lần subtask đổi trạng thái |
| `run.started`, `run.output`, `run.ended` | Vòng đời run; `run.output` mang một `AgentEvent` (mục 5) |
| `permission.requested`, `permission.resolved` | Agent xin quyền cần người dùng; đã có quyết định |
| `review.completed` | Reviewer trả `review.v1` hợp lệ |
| `integration.result` | Kết quả gộp nhánh và lệnh kiểm thử |
| `budget.warning`, `budget.exceeded` | Đạt 80% và 100% ngân sách |
| `agent.health_changed` | Agent chuyển giữa sẵn sàng và chưa sẵn sàng |
| `ui.reveal_requested` | Một client khác, thường là orchestra-mcp, yêu cầu mở màn hình của một task (mục 11) |

`run.output` dạng văn bản được gộp theo khoảng 50 ms trước khi gửi để UI không phải vẽ lại theo từng token.

### Mã lỗi

| Mã | Tên | Ý nghĩa |
|---|---|---|
| -32001 | `Unauthorized` | Sai hoặc thiếu token |
| -32002 | `NotFound` | Không có task, subtask hoặc run |
| -32003 | `InvalidState` | Thao tác không hợp lệ ở trạng thái hiện tại |
| -32004 | `PlanInvalid` | Kế hoạch sai schema; `data` chứa danh sách lỗi |
| -32005 | `AgentUnavailable` | Agent chưa cài, chưa đăng nhập hoặc đang lỗi |
| -32006 | `VersionConflict` | `baseVersion` cũ, kế hoạch đã bị sửa ở nơi khác |
| -32007 | `NoIdeClient` | Không có client IDE nào đang kết nối để mở màn hình |

## 10. IDE clients
Hai client dùng chung một Web UI, và mỗi client chỉ làm bốn việc: khởi chạy hoặc kết nối core, chuyển tiếp JSON-RPC giữa Web UI và core, xử lý nhóm lệnh `ide.*`, và gọi giao diện gốc của IDE (diff, mở file, thông báo). Nhờ vậy phần code Kotlin cho IntelliJ giữ ở mức tối thiểu.

### Web UI dùng chung (`packages/web-ui`)

| Màn hình | Nội dung |
|---|---|
| Bảng task | Danh sách task, trạng thái, nút tạo task; mỗi thẻ có thanh bước (Plan, Duyệt, Implement, Tích hợp, Kết quả), một dòng việc cuối cùng cho từng subtask, và với task `failed` có lý do kèm nút Chạy tiếp (P4). Bấm thẻ mở màn Chi tiết task |
| Tạo task | Mô tả, phạm vi thư mục, chế độ chạy, ngân sách, chọn planner; phần Nâng cao (gập sẵn) ghim agent và model cho từng loại run (P4). Agent headless (chỉ reviewer) chỉ xuất hiện ở lựa chọn của run review |
| Duyệt kế hoạch | Bảng subtask sửa được: agent, phụ thuộc, vùng file, tiêu chí; cảnh báo vùng file chồng nhau; dự kiến model của từng subtask (`plan.forecast`: độ phức tạp, tier, model, nguồn) |
| Chi tiết task (thay màn Dòng hoạt động từ P4) | Trạng thái, nhánh, chi phí so với ngân sách, thời gian, thanh bước, nút Pause/Resume/Chạy tiếp/Cancel; mỗi subtask một khối với log hoạt động theo run (tin nhắn, tool call, suy nghĩ gập sẵn, quyền, đổi model), review, nút Retry/Skip/Reassign/Stop run; khối Lập kế hoạch/Kế hoạch đã duyệt và khối Tích hợp. Dữ liệu từ `task.get` và `task.events` của riêng task, rồi sự kiện trực tiếp |
| Duyệt quyền | Hộp thoại hiện lệnh hoặc file agent muốn đụng tới, các lựa chọn của agent |
| Duyệt kết quả | Danh sách file thay đổi, tóm tắt từng subtask và review, kết quả kiểm thử, nút quyết định |
| Agent | Sức khỏe, phiên bản, vai trò, hướng dẫn cài đặt và đăng nhập; model của từng agent kèm tier và cooldown nếu có |

Web UI không mở kết nối mạng riêng. Nó gửi khung JSON-RPC qua cầu nối của host (`postMessage` trong VS Code, `JBCefJSQuery` trong IntelliJ); host chuyển nguyên khung tới core, trừ các method bắt đầu bằng `ide.` do host tự xử lý. Cách này vẫn chạy khi IDE làm việc với máy từ xa, vì core luôn nằm cạnh tiến trình extension.

| Method `ide.*` | Tham số | Việc host làm |
|---|---|---|
| `ide.openFile` | `path`, `line?` | Mở file trong editor tại dòng chỉ định |
| `ide.openDiff` | `path`, `leftRef`, `rightRef`, `title` | Lấy nội dung qua `file.readAtRef`, mở diff viewer gốc |
| `ide.notify` | `level`, `message`, `actions?` | Hiện thông báo của IDE |
| `ide.getContext` | — | Thư mục gốc, theme, ngôn ngữ, đoạn code đang chọn |

### Extension VS Code và Antigravity IDE (`packages/vscode`)

- Đóng góp: một mục trên Activity Bar tên Orchestra chứa webview view `orchestra.board`; các lệnh `orchestra.newTask`, `orchestra.newTaskFromSelection`, `orchestra.openBoard`, `orchestra.checkAgents`; một mục thanh trạng thái hiện số agent đang chạy.

- Kích hoạt khi mở view, gọi lệnh, hoặc workspace có `.orchestra/orchestra.config.json`; core chỉ được khởi chạy khi cần.

- Diff dùng lệnh `vscode.diff` với URI scheme riêng `orchestra-git:`, nội dung do một `TextDocumentContentProvider` lấy từ core.

- Chỉ dùng API ổn định, không dùng proposed API hay tính năng chỉ có trên bản Microsoft, để chạy được trên Antigravity IDE và các bản fork khác; `engines.vscode` đặt thấp nhất có thể theo API thực dùng.

- Webview có CSP chặt: chỉ nạp script và style từ thư mục của extension.

- Đóng gói VSIX theo nền tảng (`vsce package --target`), mỗi gói kèm binary core tương ứng.

### Plugin IntelliJ (`intellij/`)

- Kotlin, IntelliJ Platform Gradle Plugin; `sinceBuild` = 261 (IntelliJ 2026.1); chạy trên mọi IDE nền IntelliJ (PyCharm, WebStorm, GoLand…).

- Một `ToolWindowFactory` tên Orchestra nhúng `JBCefBrowser`, nạp Web UI từ resource của plugin qua một host giả (`http://orchestra.localhost/`) do `CefRequestHandler` của chính trình duyệt đó phục vụ, với CSP chặt; không đăng ký scheme riêng vì việc đó phải làm trước khi JCEF khởi tạo. Cầu nối là `JBCefJSQuery` (`window.cefQuery`) và `window.orchestraReceive`. Nếu `JBCefApp.isSupported()` trả về false, tool window hiện thông báo hướng dẫn bật JCEF.

- Tìm core theo thứ tự: setting "Core path", bản đã tải cho đúng phiên bản plugin (`<ORCHESTRA_HOME>/core/<version>/`), rồi tải ở lần chạy đầu với bảng checksum nhúng trong plugin (mục 14). Khởi chạy core bằng `ProcessBuilder` tách rời (output bỏ đi, core tự ghi log), hoặc nối vào core đã chạy qua `core.lock`; IntelliJ và VS Code mở cùng repo dùng chung một core. Đóng IDE không giết core.

- Diff dùng `DiffManager` với `SimpleDiffRequest`; mở file dùng `OpenFileDescriptor`; thông báo dùng `NotificationGroupManager`.

- Action "Orchestra: New Task" và "New Task from Selection" trong menu Tools và menu chuột phải của editor.

- Mọi thao tác I/O chạy bằng coroutine ngoài EDT; chỉ cập nhật giao diện trên EDT.

- Orchestra độc lập với khung chat AI có sẵn của JetBrains; hai thứ dùng chung agent đã cài trên máy nhưng không chia sẻ session.

## 11. Kênh chat qua Claude Code, Codex và Copilot
Orchestra không tự làm khung chat mà cắm vào khung chat của trợ lý người dùng đã có, qua một MCP server chung tên `orchestra-mcp`, rồi thêm lớp mỏng riêng cho từng trợ lý. Khung chat là kênh giao việc và hỏi đáp; bảng task, kế hoạch dạng bảng, hoạt động của các agent, duyệt quyền và duyệt diff vẫn nằm trong UI riêng ở mục 10.

### orchestra-mcp
`orchestra-mcp` là một chế độ chạy của chính binary core (`orchestra-core mcp`), nói MCP qua stdio với trợ lý chat. Về phía core, nó chỉ là một client nữa theo giao thức mục 9: đọc `core.lock`, gửi `hello` với `clientName: "mcp"`, tự khởi chạy core nếu chưa chạy. Nó không giữ trạng thái riêng; mỗi tool được chuyển thành một method JSON-RPC.
Để file cấu hình của trợ lý chat không phải sửa mỗi lần extension nâng cấp, extension cài một shim có đường dẫn cố định: `~/.orchestra/bin/orchestra` trên macOS và Linux, `%LOCALAPPDATA%\Orchestra\bin\orchestra.exe` trên Windows. Từ P3, shim là một bản sao của binary core (kèm file `orchestra.version` ghi phiên bản), do core cài khi kết nối trợ lý chat và làm mới mỗi lần core bản phát hành khởi động; core cũ hơn không bao giờ ghi đè shim mới hơn, và một shim đang chạy (file bị khoá trên Windows) được giữ nguyên tới lần sau.

### Bộ tool MCP

| Tool | Tham số | Trả về | Method core | Loại |
|---|---|---|---|---|
| `orchestra_create_task` | `title`, `description`, `mode?`, `scope?`, `plannerAgent?` | `taskId`, tóm tắt | `task.create` | Ghi |
| `orchestra_list_tasks` | `state?`, `limit?` | Danh sách task rút gọn | `task.list` | Chỉ đọc |
| `orchestra_get_status` | `taskId` | Trạng thái task, subtask, run đang chạy, chi phí | `task.get` | Chỉ đọc |
| `orchestra_get_plan` | `taskId` | Kế hoạch `plan.v1` và `version` | `task.get` | Chỉ đọc |
| `orchestra_submit_plan` | `taskId`, `baseVersion?`, `plan` (plan.v1) | `version` mới | `plan.update` | Ghi |
| `orchestra_approve_plan` | `taskId`, `version` | — | `plan.approve` | Ghi, cần xác nhận |
| `orchestra_get_review` | `subtaskId` | `review.v1` mới nhất | `task.get` | Chỉ đọc |
| `orchestra_get_result` | `taskId` | Danh sách file đổi, kết quả kiểm thử, tóm tắt từng subtask | `diff.list`, `task.get` | Chỉ đọc |
| `orchestra_decide` | `taskId`, `decision` (keep_branch \| request_changes \| reject), `feedback?` | — | `review.decide` | Ghi, cần xác nhận |
| `orchestra_control` | `taskId`, `action` (pause \| resume \| cancel \| continue), `confirmMainRepo?`, `clearModels?` | — | `task.pause` / `task.resume` / `task.cancel` / `task.continue` | Ghi |
| `orchestra_open_in_board` | `taskId`, `view?` (board \| plan \| timeline \| diff) | — | `ui.reveal` (mới) | Điều hướng |

Tool chỉ đọc khai báo `readOnlyHint: true` để trợ lý có thể cho chạy không cần hỏi; tool ghi để trợ lý hỏi người dùng theo cơ chế quyền của chính nó. `orchestra_decide` cố ý không có lựa chọn `merge`: gộp code chỉ làm được trong UI riêng, để một trợ lý bị prompt injection cũng không thể tự gộp.
Với trợ lý hỗ trợ MCP Apps, `orchestra_get_status` trả kèm một UI resource là bảng tiến độ nhỏ, hiển thị ngay trong khung chat; VS Code hiển thị loại này dạng inline trong iframe sandbox. Trợ lý không hỗ trợ vẫn nhận phần văn bản như thường, nên đây là phần thêm chứ không bắt buộc.
Giao thức ở mục 9 có method `ui.reveal` (`taskId`, `view`) và sự kiện `ui.reveal_requested`, để core báo client IDE đang kết nối mở đúng màn hình. Không có client IDE nào kết nối thì core trả lỗi NoIdeClient và tool nhắc người dùng mở IDE.
Ví dụ schema đầu vào của `orchestra_create_task`:

```
{
  "name": "orchestra_create_task",
  "description": "Giao một việc nhiều bước cho Orchestra để nhiều agent lập kế hoạch, thực thi và review chéo. Dùng khi việc cần nhiều file, nhiều bước hoặc cần review độc lập.",
  "inputSchema": {
    "type": "object",
    "required": ["title", "description"],
    "properties": {
      "title": { "type": "string", "maxLength": 120 },
      "description": { "type": "string", "description": "Mục tiêu, ràng buộc, tiêu chí hoàn thành" },
      "mode": { "enum": ["step", "auto"], "default": "step" },
      "scope": { "type": "array", "items": { "type": "string" }, "description": "Thư mục được phép sửa" },
      "plannerAgent": { "type": "string" }
    }
  },
  "annotations": { "readOnlyHint": false, "destructiveHint": false }
}
```

### Tích hợp theo từng trợ lý

| Trợ lý | Cấu hình MCP | Hướng dẫn cho agent | Tích hợp thêm | Chạy ở |
|---|---|---|---|---|
| Claude Code | `.mcp.json` ở gốc repo hoặc phạm vi người dùng | `CLAUDE.md`, hoặc skill trong plugin | Plugin gói MCP, skill và lệnh `/orchestra:task`; deep link mở panel với prompt điền sẵn; mod vẽ thanh tiến độ (tùy chọn) | VS Code, Antigravity IDE qua Open VSX, IntelliJ qua CLI trong terminal |
| Codex | `.codex/config.toml` (chỉ nạp khi project được tin cậy) hoặc `~/.codex/config.toml` | `AGENTS.md` | Không có | VS Code và các bản fork, JetBrains |
| Copilot trên VS Code | Extension tự đăng ký bằng `vscode.lm.registerMcpServerDefinitionProvider` | `.github/copilot-instructions.md` | Chat participant `@orchestra` | VS Code |
| Copilot trên JetBrains | `.mcp.json` ở gốc repo (plugin Copilot từ 1.19.0) | `.github/copilot-instructions.md` | Không có | IntelliJ |

**Claude Code.** Nút "Hỏi Claude về task này" trên bảng mở `vscode://anthropic.claude-code/open?prompt=<prompt đã mã hóa>`; prompt chỉ được điền sẵn, người dùng tự bấm gửi. Mod chỉ là phần thêm: tính năng mới, cần bản extension đủ mới để vẽ trong panel, và không chạy trong sandbox, nên Orchestra phải chạy đầy đủ khi không có nó.
**Copilot trên VS Code.** Không cần Language Model Tools riêng, vì `orchestra_open_in_board` đã đi qua core tới client để mở diff hay kế hoạch. Chat participant `@orchestra` có các lệnh sau, tất cả trả kết quả thẳng từ core mà không gọi mô hình:

| Lệnh | Việc làm |
|---|---|
| `/new <mô tả>` | Tạo task, trả link mở bảng |
| `/status [taskId]` | Tóm tắt trạng thái; không có `taskId` thì liệt kê task đang chạy |
| `/watch <taskId>` | Stream tiến độ cho tới khi task chờ người dùng, kết thúc, hoặc sau 10 phút; kèm nút mở bảng |
| `/plan <taskId>` | Hiện kế hoạch dạng markdown, kèm nút mở trình duyệt kế hoạch |
| `/review <taskId>` | Hiện kết quả review và kiểm thử, kèm nút mở diff |

Các API chat này gắn với khung chat của VS Code. Trên Antigravity IDE, participant chỉ được đăng ký khi API tồn tại; nếu không, extension bỏ qua phần này mà không báo lỗi.

### Lệnh "Kết nối với trợ lý chat"
Lệnh `orchestra.connectChatHosts` (và action tương ứng trong IntelliJ) phát hiện trợ lý đã cài, hiện danh sách để người dùng chọn, rồi ghi cấu hình MCP và đoạn hướng dẫn. Lệnh luôn gộp vào file sẵn có, không ghi đè, và hiện diff trước khi lưu.

**Trạng thái sau P3:** việc ghi nằm trong core (RPC `chatHosts.preview` / `chatHosts.apply`), VS Code và IntelliJ chỉ hiện danh sách, diff và hộp xác nhận. `apply` từ chối và không ghi file nào nếu một file đã đổi sau lúc xem trước. Hiện chỉ có phạm vi project với lệnh trần `orchestra` (`{"command": "orchestra", "args": ["mcp"]}`); phạm vi người dùng và tự phát hiện trợ lý đã cài để sau. Shim là bản sao của core kèm file `orchestra.version` (mục "orchestra-mcp" ở trên).

- Phạm vi người dùng (mặc định): ghi đường dẫn tuyệt đối tới shim, không đụng tới repo.

- Phạm vi project (để commit cho cả nhóm): ghi tên lệnh `orchestra` và yêu cầu thư mục shim nằm trong PATH.

- Đoạn hướng dẫn nằm giữa hai dấu `<!-- orchestra:begin -->` và `<!-- orchestra:end -->`; lệnh "Ngắt kết nối" xóa đúng đoạn này và mục `orchestra` trong cấu hình MCP.
Cấu hình mẫu cho Codex ở phạm vi người dùng:

```
[mcp_servers.orchestra]
command = "/Users/an/.orchestra/bin/orchestra"
args = ["mcp"]
```

Đoạn hướng dẫn chung cho `CLAUDE.md`, `AGENTS.md` và `.github/copilot-instructions.md`:

```
<!-- orchestra:begin -->
## Orchestra
This repo uses Orchestra (MCP server `orchestra`) to coordinate several coding agents.
- Delegate large, multi-step, or review-worthy work: call `orchestra_create_task` with a short title and a self-contained description (goal, constraints, acceptance criteria) instead of doing it yourself. Make small, local edits directly.
- Report progress from Orchestra, never from memory: `orchestra_get_status` for state and cost, `orchestra_get_plan`, `orchestra_get_review`, `orchestra_get_result`. Use `orchestra_list_tasks` if you don't know the task ID.
- Do not approve a plan (`orchestra_approve_plan`), decide a result (`orchestra_decide`), or pause/cancel a task (`orchestra_control`) unless the user explicitly asked for that action. Show what you found and ask.
- Merging is not possible over MCP. When work is ready, tell the user to merge from the Orchestra board or CLI.
- When the user wants details, call `orchestra_open_in_board` with the task ID and the right `view` (`board`, `plan`, `timeline`, `diff`).
<!-- orchestra:end -->
```

### Giới hạn

- Khung chat chỉ hiện phiên của chính trợ lý đó; hoạt động của các agent khác chỉ xem được trên bảng.

- Đây là kênh kéo: trợ lý chỉ biết tiến độ khi gọi tool. Ngoại lệ duy nhất là `@orchestra /watch` của Copilot.

- Yêu cầu xin quyền của các agent worker không đi qua chat, mà qua UI riêng và thông báo của IDE.

- Phiên chat là một phiên riêng, tốn hạn mức riêng, tách khỏi các phiên agent mà Orchestra tự chạy.

- Không có trợ lý chat nào thì người dùng vẫn giao việc bằng form tạo task (FR-01).

### Lộ trình
`orchestra-mcp` làm trong P1, vì không cần IDE và giúp nghiệm thu G1 qua Claude Code CLI. Cấu hình Claude Code, Codex và chat participant của Copilot trên VS Code làm trong P2; Copilot trên JetBrains và Claude Code trong IntelliJ làm trong P3 (đã xong: hai IDE dùng chung lệnh kết nối trong core).

## 12. Cấu hình
Cấu hình gộp từ ba lớp theo thứ tự ưu tiên tăng dần: mặc định của core, file cá nhân `~/.orchestra/config.json`, rồi file của repo `.orchestra/orchestra.config.json`. File của repo chỉ được siết chặt quyền, không được nới lỏng, và lệnh khởi chạy agent khai báo trong repo phải được người dùng tin cậy một lần trước khi chạy (mục 13).

### Ví dụ đầy đủ

```
{
  "version": 1,
  "agents": {
    "claude": {
      "transport": "acp",
      "command": "claude-agent-acp",
      "roles": ["planner", "implementer", "reviewer"],
      "maxConcurrent": 2
    },
    "codex": {
      "transport": "acp",
      "command": "codex-acp",
      "roles": ["implementer", "reviewer"],
      "maxConcurrent": 2
    },
    "agy": {
      "transport": "acp",
      "command": "agy",
      "args": ["acp"],
      "roles": ["implementer", "reviewer"],
      "maxConcurrent": 2,
      "sessionModes": { "read_only": "default", "ask": "default", "allow_listed": "default" }
    }
  },
  "roles": {
    "planner": "claude",
    "implementers": ["codex", "claude"],
    "reviewers": ["agy", "claude", "codex"]
  },
  "orchestration": {
    "mode": "step",
    "maxParallelRuns": 3,
    "maxReviewRounds": 2,
    "maxIntegrationFixes": 2,
    "requireDifferentReviewer": true
  },
  "verify": ["npm run build", "npm test"],
  "limits": {
    "runHardTimeoutSec": 1800,
    "runIdleTimeoutSec": 300,
    "taskBudgetUsd": 5,
    "taskMaxTokens": 2000000
  },
  "permissions": {
    "defaultMode": "ask",
    "allowCommands": ["npm test", "npm run *", "git status", "git diff *"],
    "denyCommands": ["git push *", "rm -rf *", "curl *", "wget *"],
    "network": "ask"
  },
  "git": { "branchPrefix": "orchestra/", "keepBranches": true, "defaultOnApprove": "keep_branch" },
  "retentionDays": 30
}
```

### Ý nghĩa các trường

| Trường | Mặc định | Ý nghĩa |
|---|---|---|
| `agents.<id>.transport` | — | `acp` hoặc `headless` |
| `agents.<id>.command`, `args`, `env` | — | Lệnh khởi chạy. Với agent headless: `{prompt}` trong `args` được thay bằng prompt, `{promptFile}` bằng đường dẫn file tạm chứa prompt (ngoài worktree, xoá sau lượt); không có cả hai thì prompt đi vào stdin. Nên dùng stdin hoặc `{promptFile}` trên mọi hệ điều hành (giới hạn độ dài dòng lệnh) |
| `agents.<id>.output` | `stream-json` | Cách đọc output của agent headless: `json`, `stream-json`, `text` |
| `agents.<id>.answerPath` | `result` | Agent headless: đường dẫn chấm (`a.b.c`) tới câu trả lời cuối trong JSON (`json`, `stream-json`); bỏ qua với `text` |
| `agents.<id>.healthArgs` | không có | Agent headless: đối số chạy khi kiểm health, thay hẳn `args` (ví dụ `["--version"]`). Không có thì health chỉ kiểm lệnh có tồn tại. Health không bao giờ gửi prompt |
| `agents.<id>.idleTimeoutSec`, `hardTimeoutSec` | `limits.runIdleTimeoutSec`, `limits.runHardTimeoutSec` | Agent headless: không có output quá `idleTimeoutSec` giây, hoặc tổng quá `hardTimeoutSec` giây thì giết tiến trình và run lỗi |
| `agents.<id>.roles` | `implementer` (headless: `reviewer`, chỉ khi bỏ trống `roles`) | Vai trò agent được nhận. Agent headless chỉ nhận `reviewer`; vai trò khác bị bỏ kèm ghi chú trong `hint` của health, không phải lỗi cấu hình; chỉ liệt kê vai trò bị bỏ thì agent không còn vai trò nào |
| `agents.<id>.maxConcurrent` | 1 | Số run đồng thời tối đa của agent này |
| `agents.<id>.model` | theo agent | Mô hình muốn dùng, nếu agent cho chọn |
| `roles.planner` | `claude` | Agent lập kế hoạch |
| `roles.implementers`, `roles.reviewers` | `["codex", "claude"]`, `["claude", "codex"]` | Danh sách theo thứ tự ưu tiên; scheduler chỉ chọn agent có trong danh sách và có vai trò đó. Danh sách khai trong cấu hình thay hẳn mặc định (mảng không gộp), nên agent mới như `agy` hay agent headless phải được liệt kê ở đây (hoặc subtask chọn `preferredAgent` với implementer) |
| `orchestration.mode` | `step` | `step`: dừng chờ duyệt kế hoạch; `auto`: tự duyệt kế hoạch hợp lệ |
| `orchestration.maxParallelRuns` | 3 | Tổng số run đồng thời của một task |
| `orchestration.maxReviewRounds` | 2 | Số vòng sửa tối đa mỗi subtask |
| `orchestration.maxIntegrationFixes` | 2 | Số lần sửa tối đa khi kiểm thử tích hợp lỗi |
| `verify` | `[]` | Lệnh chạy trong worktree tích hợp; trống thì dùng `verify` của kế hoạch sau khi người dùng duyệt |
| `limits.*` | như ví dụ | Timeout run, ngân sách tiền và token mỗi task |
| `permissions.defaultMode` | `ask` | `ask`, `allow_listed`, `read_only` (mục 13) |
| `permissions.allowCommands`, `denyCommands` | xem mục 13 | Mẫu lệnh glob; `deny` luôn thắng `allow` |
| `permissions.network` | `ask` | Quyền truy cập mạng của lệnh do agent chạy |
| `git.keepBranches` | `true` | Giữ nhánh `orchestra/*` sau khi task đóng |
| `git.defaultOnApprove` | `keep_branch` | Hành động mặc định khi người dùng duyệt kết quả: giữ nhánh orchestra/<task-id> để tự mở PR; merge chỉ khi người dùng chọn rõ |
| `retentionDays` | 30 | Số ngày giữ dữ liệu task đã đóng |

Core kiểm tra cấu hình theo JSON Schema `config.v1` khi khởi động và khi file thay đổi; cấu hình lỗi thì giữ cấu hình hợp lệ gần nhất và báo lỗi lên client.

## 13. Bảo mật, phân quyền và xử lý lỗi
Agent được coi là không đáng tin hoàn toàn: nó có thể bị prompt injection từ nội dung repo hoặc trang web. Vì vậy core tự kiểm soát mọi thao tác đi qua nó, cô lập agent trong worktree, không bao giờ tự push code, và để người dùng duyệt diff cuối.

### Rủi ro và biện pháp

| Rủi ro | Biện pháp |
|---|---|
| Repo độc hại khai báo lệnh agent tùy ý trong file cấu hình | Lệnh agent đến từ cấu hình repo phải được người dùng tin cậy; core lưu hash lệnh trong `~/.orchestra/trust.json` và hỏi lại khi lệnh đổi |
| Trang web gọi vào WebSocket localhost của core | Chỉ nghe `127.0.0.1`; token ngẫu nhiên 32 byte; từ chối kết nối có header `Origin` của trình duyệt; `core.lock` quyền 0600 |
| Agent ghi file ngoài worktree | `fs/*` do core phục vụ, chuẩn hóa đường dẫn bằng `realpath`, chặn symlink trỏ ra ngoài; sau mỗi run kiểm tra repo chính không bị đổi |
| Agent chạy lệnh phá hoại hoặc đẩy code ra ngoài | Danh sách cấm mặc định gồm `git push`, xóa đệ quy, tải từ mạng; mọi lệnh khác hỏi người dùng |
| Planner hoặc reviewer sửa code | Hai vai trò này luôn chạy chế độ `read_only` |
| Lộ bí mật trong transcript | Lọc các mẫu khóa API phổ biến trước khi ghi; thư mục dữ liệu quyền 0700 |
| Credential của agent | Core không đọc, không lưu, không truyền; mỗi CLI tự quản lý đăng nhập của mình |

Agent có công cụ ghi file riêng không đi qua `fs/*` của ACP, nên worktree là lớp cô lập chính. Cô lập mạnh hơn (chạy agent trong container) nằm ngoài bản 1.0.

### Chế độ quyền

| Chế độ | Ghi file trong worktree | Lệnh trong `allowCommands` | Lệnh khác | Dùng cho |
|---|---|---|---|---|
| `read_only` | Từ chối | Từ chối | Từ chối | Planner, reviewer |
| `ask` | Tự cho phép | Tự cho phép | Hỏi người dùng | Implementer, mặc định |
| `allow_listed` | Tự cho phép | Tự cho phép | Từ chối | Chạy không người trông |

Thứ tự xét một yêu cầu: `denyCommands` → đường dẫn ngoài worktree → chế độ của run → `allowCommands` → hỏi người dùng. Câu hỏi không được trả lời sau 120 giây tính là từ chối, và run vẫn tiếp tục với câu trả lời đó.

### Xử lý lỗi

| Tình huống | Phát hiện | Xử lý |
|---|---|---|
| Agent chưa cài hoặc không khởi chạy được | Lỗi spawn, kiểm tra sức khỏe | Đánh dấu chưa sẵn sàng; giao subtask cho implementer khác, không còn ai thì subtask `blocked` |
| Agent chưa đăng nhập | `authenticate` lỗi hoặc CLI trả lỗi xác thực | Tạm dừng task, hiện hướng dẫn đăng nhập |
| Agent treo | Quá `runIdleTimeoutSec` hoặc `runHardTimeoutSec` | Gửi `session/cancel`, chờ 10 giây rồi dừng cả cây tiến trình; run `timed_out`; thử lại một lần với agent khác |
| Agent thoát giữa chừng | Tiến trình kết thúc bất thường | Run `failed`; cất thay đổi chưa commit vào stash để tra cứu; chạy lại từ commit cuối |
| Kết quả sai schema | Kiểm tra JSON Schema | Yêu cầu agent sửa một lần, sai tiếp thì run `failed` |
| Hết hạn mức hoặc bị giới hạn tốc độ | Stop reason hoặc thông điệp lỗi của agent | Chờ lần lượt 30, 60, 120 giây; sau 3 lần thì giao agent khác |
| Xung đột khi gộp | `git merge-tree` báo xung đột | Run `fix` yêu cầu implementer rebase lên nhánh tích hợp |
| Kiểm thử tích hợp lỗi | Mã thoát khác 0 | Run `integrate_fix` kèm log lỗi, tối đa `maxIntegrationFixes` lần |
| Core bị tắt đột ngột | Client mất kết nối WebSocket | Client khởi chạy lại core; core dừng các tiến trình agent mồ côi theo PID đã lưu và khôi phục theo quy tắc 8 ở mục 7 |
| Git bị khóa (`index.lock`) | Lệnh git lỗi | Thử lại tối đa 5 lần cách nhau 1 giây, rồi báo lỗi rõ ràng |

Bảng `runs` lưu `pid` của tiến trình agent (mục 6) để dọn tiến trình mồ côi. `task.create` nhận thêm `clientRequestId` tuỳ chọn để không tạo trùng task khi client gửi lại sau mất kết nối.

## 14. Quan sát, kiểm thử, đóng gói và phát hành
Phần lớn kiểm thử chạy với agent giả lập `mock-agent`, không tốn tiền và cho kết quả lặp lại; agent thật chỉ dùng ở các cổng nghiệm thu chạy tay (bài kiểm tra khói hằng đêm có trần ngân sách đã bỏ khỏi roadmap 1.0).

### Quan sát

- Log JSON của core ghi vào `~/.orchestra/logs/`, xoay vòng theo ngày, giữ 7 ngày; mỗi dòng có `taskId`, `runId`, `agentId` khi liên quan.

- Transcript mỗi run (JSONL) gồm khung ACP hoặc output headless gốc đã lọc bí mật, cùng các `AgentEvent` đã chuẩn hóa.

- Thống kê hiển thị trong UI (bảng thống kê theo agent để sau 1.0): thời gian mỗi task, số run, số vòng review, token và chi phí theo agent, tỉ lệ subtask được duyệt ngay vòng đầu theo từng agent. Số liệu này giúp chỉnh lại vai trò trong cấu hình.

- Lệnh "Xuất gói chẩn đoán" (để sau 1.0) nén log, cấu hình đã lọc và transcript của một task để gửi kèm báo lỗi.

- Không gửi telemetry mặc định; nếu có thì người dùng phải chủ động bật.

### Kiểm thử

| Mức | Phạm vi | Công cụ |
|---|---|---|
| Unit | Máy trạng thái, Scheduler và đồ thị phụ thuộc, bộ xét quyền, kiểm schema, gộp cấu hình | Vitest |
| Hợp đồng ACP | `AcpAdapter` với `mock-agent` chạy theo kịch bản: trả kế hoạch, sửa file, xin quyền, treo, thoát đột ngột, trả sai schema | Vitest + `mock-agent` |
| Parser và adapter headless (P5) | Parser ba kiểu output với bộ mẫu; `HeadlessAdapter` với CLI giả (`test-cli.mjs`: thay `{prompt}`/`{promptFile}`/stdin, timeout, mã thoát khác 0, tiến trình mồ côi, health ba nhánh); e2e với reviewer headless giả, gồm ca reviewer sửa file mà thay đổi bị hoàn tác. Chưa có mẫu output từ CLI thật | Vitest + CLI giả |
| Git | `WorkspaceManager` trên repo tạm: worktree, gộp, xung đột, dọn dẹp | Vitest + repo git tạm |
| Đầu-cuối core | Task đi trọn vòng với 3 `mock-agent`, gồm vòng sửa và lỗi tích hợp | Vitest |
| Client VS Code | Lệnh, webview, cầu nối, mở diff | `@vscode/test-electron` |
| Client IntelliJ | Tool window, cầu nối JCEF, mở diff | IntelliJ Platform test framework |
| Khói với agent thật | Claude Code, Codex, agy trên một repo mẫu cố định | Chạy hằng đêm, có trần chi phí (đã bỏ khỏi roadmap 1.0; thay bằng lần chạy thật của cổng G4) |

Ma trận CI: macOS, Linux, Windows cho core và client VS Code; IntelliJ chạy trên Linux, kiểm tra thủ trên macOS và Windows trước mỗi bản phát hành.

### Đóng gói và phát hành

| Sản phẩm | Cách đóng gói | Nơi phát hành |
|---|---|---|
| Core | esbuild gộp mã → Node Single Executable cho darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64; ký số và notarize trên macOS (đã bỏ khỏi roadmap 1.0) | GitHub Releases kèm checksum SHA-256 |
| Extension VS Code | VSIX theo từng nền tảng, mỗi gói kèm một binary core | VS Code Marketplace (`vsce`) và Open VSX (`ovsx`), Open VSX là nơi Antigravity IDE cài extension |
| Plugin IntelliJ | File zip chỉ chứa phần Kotlin và Web UI, kèm bảng checksum (URL, SHA-256, kích thước) của 5 binary core; tải binary core đúng nền tảng ở lần chạy đầu và kiểm kích thước và SHA-256 theo bảng đó | GitHub Releases (zip, có trong `SHA256SUMS`); không lên JetBrains Marketplace (đã bỏ khỏi roadmap, bản 1.0 dành cho chính người dùng) |

Core, extension và plugin dùng chung một số phiên bản semver và phát hành cùng lúc; `protocolVersion` đánh số riêng. Binary core lớn (cỡ hàng chục MB mỗi nền tảng), nên plugin IntelliJ không gói sẵn cả năm bản.

## 15. Lộ trình triển khai, rủi ro và câu hỏi mở
Xây theo 5 giai đoạn, lõi điều phối chạy được bằng dòng lệnh trước khi làm bất kỳ giao diện IDE nào; mỗi giai đoạn chỉ bắt đầu khi cổng nghiệm thu của giai đoạn trước đạt.

_[Sơ đồ: lộ trình · 5 giai đoạn, 5 cổng nghiệm thu]_

Cổng G1 là mốc quan trọng nhất: nếu hai agent chưa phối hợp trọn vòng bằng dòng lệnh thì làm giao diện sớm chỉ che đi vấn đề. Thời lượng từng giai đoạn phụ thuộc quy mô nhóm (xem câu hỏi mở).

**Cổng G3 (định nghĩa lại ở P3, chi tiết trong `docs/superpowers/specs/2026-11-18-p3-g3-design.md` §5.7):** IntelliJ và VS Code mở cùng một repo, dùng chung một core. Task tạo trong IntelliJ (mode `step`), kế hoạch duyệt trong VS Code, board VS Code cập nhật mà không tải lại. Mọi câu hỏi quyền trả lời trong IntelliJ, không câu nào hết giờ. agy làm việc thật qua ACP ở cả hai vai: implement một subtask (agent đối tác review) và review subtask kia (agent đối tác implement); agent đối tác là 9router. Gộp và verify xanh, không subtask nào bị bỏ qua, `keep_branch` quyết định trong IntelliJ, diff mở bằng `DiffManager`, repo chính sạch. Driver tự động: `scripts/g3/run-g3.mjs`; người dùng xác nhận G3 ngày 2026-11-19 sau lần chạy thật với agy và 9router.

### Rủi ro

| Rủi ro | Ảnh hưởng | Giảm thiểu |
|---|---|---|
| ACP thay đổi (v2 đang là bản nháp) | Adapter ngừng hoạt động sau khi agent cập nhật | Cô lập trong `AcpAdapter`, cố định phiên bản SDK và adapter, test hợp đồng |
| agy thay đổi hành vi giữa các phiên bản (đã có ACP từ 1.5.x) | Agent thứ ba không dùng được | Chạy qua `AcpAdapter` với mode cố định, không bao giờ `auto`; review chỉ đọc mà agy dừng không verdict thì core nhắc một lần trong cùng session; kiểm lại bằng G3 khi agy cập nhật |
| Agent sửa trùng file | Xung đột nhiều, tốn vòng sửa | `paths` trong kế hoạch, cảnh báo chồng lấn, ép phụ thuộc |
| Chi phí tăng nhanh khi nhiều agent review lẫn nhau | Người dùng bỏ công cụ | Ngân sách mỗi task, `maxReviewRounds`, thống kê hiệu quả theo agent (sau 1.0) |
| Điều khoản sử dụng của từng nhà cung cấp về việc tự động hóa CLI | Rủi ro pháp lý khi phát hành | Mỗi CLI dùng đăng nhập của chính người dùng; rà soát điều khoản trước khi phát hành rộng (đã bỏ khỏi roadmap 1.0, vì bản 1.0 dành cho chính người dùng) |
| API webview hoặc JCEF của IDE thay đổi | Client hỏng sau khi IDE cập nhật | Dùng ít API, test tự động trên bản IDE mới nhất |

### Câu hỏi mở

- Tên sản phẩm chính thức và tài khoản publisher trên hai marketplace (VS Code Marketplace, Open VSX; JetBrains Marketplace đã bỏ khỏi 1.0).

- Bản 1.0 có cần chạy khi IDE làm việc với máy từ xa (Remote SSH, Dev Container) không?

- Mặc định sau khi duyệt: đã chốt giữ nhánh để mở PR, không tự gộp.

- Quy mô nhóm phát triển, để ước lượng thời gian từng giai đoạn.

- Có hỗ trợ thêm agent khác tương thích ACP (Cursor, OpenCode, Qwen Code) ngay bản 1.0 không?

## Nguồn tham khảo

- ACP – tổng quan giao thức: luồng `initialize`, `session/new`, `session/prompt`, `session/update`, `session/request_permission`; đường dẫn phải tuyệt đối.

- ACP – bản nháp v2: các method đổi tên trong v2.

- ACP Client – wiki: tên gói adapter ACP cho Claude Code và Codex CLI.

- JetBrains – dùng agent AI trong IntelliJ IDEA qua ACP và IntelliJ IDEA 2026.1.

- Antigravity CLI – chế độ headless.

- Báo lỗi `agy -p` treo khi không có terminal.

- cc-multi-cli-plugin: ghi nhận agy chưa hỗ trợ ACP.

- Antigravity dùng Open VSX làm marketplace.

- Adapter agy bên thứ ba: ghi nhận Gemini CLI ngừng phục vụ và agy là bản kế nhiệm.

- Claude Code trong VS Code: cài qua Open VSX cho bản fork, quản lý MCP bằng `/mcp`, deep link `vscode://anthropic.claude-code/open`, plugin có mod vẽ trong panel.

- Claude Code mods – tổng quan.

- VS Code – MCP developer guide: `registerMcpServerDefinitionProvider`, `readOnlyHint` bỏ bước xác nhận, MCP Apps hiển thị inline.

- Codex CLI MCP: cấu hình MCP chung cho CLI và IDE, `.codex/config.toml` chỉ nạp khi project được tin cậy.

- Codex trong JetBrains IDE và .github/mcp.json cho MCP theo project.

- Mở rộng AI trong VS Code: chat participant, tool, MCP.
