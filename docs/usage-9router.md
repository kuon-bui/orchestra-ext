# Hướng dẫn sử dụng 9router-acp với Orchestra

Tài liệu này hướng dẫn cách cấu hình và sử dụng **9router-acp** làm adapter ACP cho Orchestra, hỗ trợ chọn model linh hoạt theo từng loại công việc (`plan`, `implement`, `review`, `fix`, `integrate_fix`) và tự động định tuyến LLM qua server 9router.

---

## 1. Chuẩn bị 9router-acp

Trước khi tích hợp vào Orchestra:

1. **Khởi tạo cấu hình ban đầu:**
   Chạy wizard khởi tạo trong một terminal có TTY:
   ```bash
   9router-acp --init
   ```
   Nếu chưa có cấu hình (`config.json`), khi Orchestra spawn non-interactive (không có TTY), `9router-acp` sẽ thoát ngay với mã thoát `1` cùng thông báo:
   ```text
   Run "9router-acp --init" in a terminal to configure.
   ```
   Tiến trình không bị treo hay chờ đợi stdin.
2. **Build mã nguồn:**
   Trong thư mục mã nguồn của `9router-acp`:
   ```bash
   npm run build
   ```
   Đảm bảo file `dist/cli.js` đã được biên dịch thành công.
3. **Kiểm tra trạng thái (từ bản có `--check`):**
   ```bash
   node dist/cli.js --check
   ```
   Mã thoát: `0` (sẵn sàng), `2` (lỗi cấu hình), `3` (không kết nối được 9router), `4` (defaultModel không khả dụng).

---

## 2. Hành vi khởi động và vận hành

- **Truy vấn danh sách model:** Mỗi lần spawn, `9router-acp` gửi request `GET /v1/models` (timeout 10s) tới server 9router. Nếu truy vấn lỗi, nó sẽ fallback về danh sách model đã cache từ lần trước; nếu chưa từng cache, tiến trình thoát lỗi.
- **Tính khả dụng của agent:** Nếu `defaultModel` trong cấu hình không có trong danh sách model khả dụng, `9router-acp` từ chối khởi động, khiến toàn bộ agent bị coi là không sẵn sàng (`unhealthy`).
- **Cấu hình bổ sung:** Model picker của adapter còn đọc cấu hình quyền và settings từ `<cwd>/.claude/settings*.json`.
- **Biến môi trường:** Có thể tinh chỉnh agent qua `agents.<id>.env` trong file cấu hình Orchestra (ví dụ `NINEROUTER_BACKGROUND_MODEL`). **Tuyệt đối không đặt `NINEROUTER_API_KEY` vào cấu hình Orchestra**. Orchestra không bao giờ đọc file cấu hình `config.json` hay API key của 9router.

---

## 3. Cấu hình Orchestra (`~/.orchestra/config.json`)

Thêm agent `9router` vào cấu hình Orchestra với khai báo `modelTiers` để bật tính năng tự động gợi ý model theo độ phức tạp công việc:

```json
{
  "version": 1,
  "agents": {
    "9router": {
      "transport": "acp",
      "command": "node",
      "args": ["C:/Users/kuon/code/9router-acp/dist/cli.js"],
      "roles": ["planner", "implementer", "reviewer"],
      "maxConcurrent": 3,
      "modelTiers": {
        "cx/gpt-6-luna": { "tier": "quality", "provider": "openai" },
        "cc/claude-sonnet-4-6": { "tier": "balanced", "provider": "anthropic" },
        "ds/deepseek-v4-flash": { "tier": "fast", "provider": "deepseek" },
        "gemini/gemini-2.5-flash": { "tier": "fast", "provider": "google" }
      }
    }
  },
  "roles": {
    "planner": "9router",
    "implementers": ["9router"],
    "reviewers": ["9router"]
  }
}
```

> **Lưu ý cho agent tự cấu hình dùng `codex-acp`:** Nếu bạn khai báo thêm một agent chạy `codex-acp` dưới ID khác `"codex"` (ví dụ `"codex-fast"`), hãy khai báo tường minh `"sessionModes": { "read_only": "read-only", "ask": "workspace-write", "allow_listed": "workspace-write" }` trong mục `agents.<id>` (và chạy `orchestra trust --repo <repo>` nếu đặt trong config repo). Nếu bỏ trống, `codex-acp` mặc định vào mode `agent` và để Guardian tự duyệt quyền thay cho `PermissionBroker`. Agent built-in `"codex"` đã được điền sẵn bảng ánh xạ này.

---

## 4. Sử dụng qua CLI và MCP

### 4.1. Xem danh sách model và trạng thái cooldown
```bash
orchestra agents
```
Lệnh hiển thị mỗi agent cùng các model khả dụng, hạng (`tier`), nhà cung cấp (`provider`), và thời gian cooldown nếu model vừa gặp lỗi:
```text
9router          acp      roles=planner,implementer,reviewer ready=true installed=true
  cx/gpt-6-luna                  quality    openai
  cc/claude-sonnet-4-6           balanced   anthropic
  ds/deepseek-v4-flash           fast       deepseek      cooldown until 14:35
```

### 4.2. Ghim model khi tạo task với `--model`
Cờ `--model <kind>=[<agent>:]<model>` có thể lặp lại cho các loại run (`plan`, `implement`, `review`, `fix`, `integrate_fix`, `all`). Khi ghim kèm agent (`<kind>=<agent>:<model>`), agent ghim là ứng viên duy nhất cho loại việc đó và thay thế lựa chọn tự động của Scheduler cũng như `preferredAgent` trong plan (chờ nếu agent bận, `blocked` nếu không khả dụng hoặc bị loại).

```bash
# Ghim model chất lượng cao cho plan, model nhanh cho implement
orchestra run "Tạo module xác thực JWT" \
  --model plan=9router:cx/gpt-6-luna \
  --model implement=ds/deepseek-v4-flash

# Ghim all (áp dụng cho plan, implement, fix, integrate_fix, trừ review)
orchestra run "Refactor helper functions" \
  --model all=9router:ds/deepseek-v4-flash \
  --model review=9router:cx/gpt-6-luna
```

### 4.3. Sử dụng qua MCP
Tool `orchestra_create_task` chấp nhận tham số `models`:
```json
{
  "title": "Tạo module xác thực JWT",
  "description": "Chi tiết yêu cầu...",
  "models": {
    "plan": { "agent": "9router", "model": "cx/gpt-6-luna" },
    "implement": { "model": "ds/deepseek-v4-flash" }
  }
}
```

---

## 5. Giới hạn đã biết

1. **Chi phí báo cáo:** 9router-acp báo chi phí thông qua harness Claude Code. Với các model không phải Anthropic (OpenAI, DeepSeek, Google), số liệu chi phí USD báo cáo có thể không chính xác. Ngân sách task (`budgetUsd`) chỉ mang tính chất tham khảo khi sử dụng 9router.
2. **Model chạy nền (Background model):** Claude Code tự chạy các tác vụ nền (tóm tắt, đặt tiêu đề, subagent haiku) trên model nền do 9router-acp chỉ định (`ANTHROPIC_DEFAULT_HAIKU_MODEL`). Model do Orchestra chọn áp dụng cho prompt chính của session.
3. **Model combo:** Các combo của 9router hiển thị như model thông thường; để Orchestra tự gợi ý, combo cần được khai báo tường minh trong `modelTiers`.
4. **Chia sẻ server:** Các phiên chạy song song của 9router-acp dùng chung server 9router cục bộ và chia sẻ rate limit/hạn mức từ các nhà cung cấp upstream.
