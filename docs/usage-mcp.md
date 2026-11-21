# Hướng dẫn sử dụng Orchestra qua MCP (`orchestra-mcp`)

`orchestra-mcp` là chế độ chạy MCP server qua stdio của Orchestra core, cho phép các trợ lý chat AI (Claude Code, Codex, GitHub Copilot) giao việc, theo dõi tiến độ, và tương tác với Orchestra mà không cần mở IDE.

---

## 1. Khởi chạy và kiến trúc

`orchestra-mcp` hoạt động như một client RPC kết nối vào Orchestra core của repository:
- Giao thức: Model Context Protocol (MCP) qua `stdio`.
- Kết nối core: Tự động phát hiện core đang chạy qua `.orchestra/core.lock` hoặc khởi chạy core ngầm (`connectOrSpawn` với `clientName: "mcp"`).
- Không lưu trạng thái riêng: Mọi thao tác được chuyển tiếp thành các lệnh JSON-RPC tới core.

### Chạy trực tiếp

```bash
# Trong thư mục repository
orchestra mcp

# Hoặc qua Node.js từ mã nguồn
node <đường-dẫn-repo>/packages/core/src/cli/main.ts mcp --repo <đường-dẫn-repo>
```

---

## 2. Cấu hình theo từng trợ lý chat

### 2.1. Claude Code CLI

Thêm MCP server vào Claude Code:

```bash
claude mcp add orchestra -- node <đường-dẫn-tuyệt-đối-repo>/packages/core/src/cli/main.ts mcp
```

Hoặc thêm trực tiếp vào file `.mcp.json` ở thư mục gốc repo:

```json
{
  "mcpServers": {
    "orchestra": {
      "command": "node",
      "args": ["<đường-dẫn-tuyệt-đối-repo>/packages/core/src/cli/main.ts", "mcp"]
    }
  }
}
```

### 2.2. Codex

Thêm vào file cấu hình `~/.codex/config.toml` (phạm vi người dùng) hoặc `.codex/config.toml` (phạm vi project khi project được tin cậy):

```toml
[mcp_servers.orchestra]
command = "node"
args = ["<đường-dẫn-tuyệt-đối-repo>/packages/core/src/cli/main.ts", "mcp"]
```

### 2.3. Hướng dẫn chung cho Agent

Thêm đoạn hướng dẫn sau vào `CLAUDE.md`, `AGENTS.md` hoặc `.github/copilot-instructions.md` trong repository:

```markdown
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

---

## 3. Danh mục 11 công cụ MCP

| Công cụ | Tham số | Quyền / Gợi ý | Mô tả & Ánh xạ Core |
| :--- | :--- | :--- | :--- |
| `orchestra_create_task` | `title` (string, max 120), `description` (string), `mode?` (`step` \| `auto`), `scope?` (string[]), `plannerAgent?` (string) | Ghi (`readOnlyHint: false`) | Tạo task mới cho Orchestra điều phối (`task.create`). |
| `orchestra_list_tasks` | `state?` (TaskState), `limit?` (number, mặc định 20) | Chỉ đọc (`readOnlyHint: true`) | Liệt kê danh sách các task gần đây (`task.list`). |
| `orchestra_get_status` | `taskId` (string) | Chỉ đọc (`readOnlyHint: true`) | Xem trạng thái task, subtasks, runs đang chạy và chi phí (`task.get`). |
| `orchestra_get_plan` | `taskId` (string) | Chỉ đọc (`readOnlyHint: true`) | Lấy kế hoạch phân rã `plan.v1` và phiên bản hiện tại (`task.get`). |
| `orchestra_submit_plan` | `taskId` (string), `baseVersion` (number), `plan` (object) | Ghi (`readOnlyHint: false`) | Cập nhật kế hoạch phân rã subtask (`plan.update`). |
| `orchestra_approve_plan` | `taskId` (string), `version` (number) | Ghi (`readOnlyHint: false`) | Duyệt kế hoạch để bắt đầu thực thi (`plan.approve`). |
| `orchestra_get_review` | `subtaskId` (string) | Chỉ đọc (`readOnlyHint: true`) | Lấy kết quả review `review.v1` mới nhất của subtask (`task.get`). |
| `orchestra_get_result` | `taskId` (string) | Chỉ đọc (`readOnlyHint: true`) | Xem diff thay đổi, kết quả kiểm thử và trạng thái subtasks (`diff.list`, `task.get`). |
| `orchestra_decide` | `taskId` (string), `decision` (`keep_branch` \| `request_changes` \| `reject`), `feedback?` (string) | Ghi (`readOnlyHint: false`) | Quyết định nghiệm thu task (`review.decide`). **Lưu ý: Không hỗ trợ `merge` qua MCP.** |
| `orchestra_control` | `taskId` (string), `action` (`pause` \| `resume` \| `cancel` \| `continue`), `confirmMainRepo?` (boolean, chỉ với `continue`), `clearModels?` (mảng loại run `plan` \| `implement` \| `review` \| `fix` \| `integrate_fix`, chỉ với `continue`: bỏ ghim model của các loại đó) | Ghi (`readOnlyHint: false`) | Điều khiển tiến trình task (`task.pause`, `task.resume`, `task.cancel`, `task.continue`). `continue` chạy tiếp task `failed` từ chỗ nó hỏng (cùng task, cùng nhánh, không duyệt lại kế hoạch). Nếu task hỏng vì repo chính bị sửa, tool trả lại lý do và danh sách file đã đổi; hãy cho người dùng xem rồi mới gọi lại với `confirmMainRepo: true`. Cũng báo rõ khi đã chạm trần ngân sách hoặc thiếu nhánh. `clearModels` bỏ ghim trước khi gộp ghim mới; tool từ chối (`InvalidParams`) nếu một loại run vừa bị bỏ ghim vừa được ghim lại. Core cũ (trước P5) bỏ qua `clearModels` mà không báo lỗi. |
| `orchestra_open_in_board` | `taskId` (string), `view?` (`board` \| `plan` \| `timeline` \| `diff`) | Điều hướng (`readOnlyHint: false`) | Yêu cầu IDE mở giao diện bảng trực quan (`ui.reveal`). |

---

## 4. Quy tắc an toàn & Lưu ý

1. **Chặn `merge` qua MCP:** Để phòng tránh rủi ro prompt injection khiến trợ lý AI tự ý gộp code vào nhánh chính, công cụ `orchestra_decide` chỉ hỗ trợ `keep_branch`, `request_changes` và `reject`. Thao tác gộp nhánh (`merge`) bắt buộc phải thực hiện trên UI riêng hoặc CLI với sự xác nhận trực tiếp của người dùng.
2. **Xử lý khi chưa mở IDE:** Khi gọi `orchestra_open_in_board` mà chưa có IDE client (VS Code/IntelliJ) kết nối, công cụ trả về thông báo hướng dẫn người dùng mở IDE thay vì báo lỗi hệ thống.
3. **Phân biệt quyền đọc/ghi:** Các công cụ chỉ đọc đều gắn cờ `annotations.readOnlyHint: true` giúp các trợ lý AI có thể tự động gọi mà không cần hỏi xác nhận phiền hà.
