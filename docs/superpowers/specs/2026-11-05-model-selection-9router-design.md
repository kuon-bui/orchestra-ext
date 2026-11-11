# Thiết kế: chọn model theo loại việc, tự gợi ý theo độ phức tạp, và hỗ trợ 9router-acp

Ngày: 2026-11-05 · Trạng thái: chờ duyệt

## 1. Mục đích

Người dùng có một agent ACP tự viết là **9router-acp** (`https://github.com/kuon-bui/9router-acp`, bản local tại `C:\Users\kuon\code\9router-acp`). Nó là Claude Code (`@agentclientprotocol/claude-agent-acp@0.95.0`) nhưng gọi model qua **9router**, một server LLM tự host gom nhiều nhà cung cấp (tiền tố `cx/` OpenAI, `cc/` Anthropic, `ds/` DeepSeek, `gemini/` Google…). Cùng một harness, chất lượng và chi phí phụ thuộc hoàn toàn vào model được gắn cho session.

Người dùng muốn:
1. Dùng 9router-acp làm agent trong Orchestra.
2. **Chọn model cho từng loại việc** (plan, implement, review, fix, integrate_fix), **ngay lúc tạo task**.
3. Loại nào không chọn thì **Orchestra tự gợi ý**, dựa trên **độ phức tạp** của việc để cân giữa chất lượng, chi phí và tốc độ.

Cơ chế làm **chung cho mọi agent ACP cho phép chọn model** (Claude, Codex cũng dùng được), 9router-acp chỉ là trường hợp đầu tiên.

## 2. Mục tiêu, ngoài phạm vi, điều không được xảy ra

**Mục tiêu**
- Mỗi run chạy đúng một model xác định, được ghi lại cùng nguồn gốc của lựa chọn.
- Người dùng chỉ định model theo loại việc khi tạo task, qua CLI `orchestra run` và tool MCP `orchestra_create_task`.
- Tự gợi ý: planner chấm độ phức tạp từng subtask; Orchestra ánh xạ độ phức tạp → hạng model → model cụ thể.
- Review chéo vẫn đúng tinh thần spec khi implementer và reviewer cùng là một agent 9router nhưng khác model.
- Model lỗi (429/503/hết hạn mức) thì chuyển model khác có ghi lại, không làm hỏng task.

**Ngoài phạm vi lần này**
- Giao diện IDE (web-ui, VS Code): P2 đang tạm dừng tới khi G1 đạt. Thiết kế chừa dữ liệu (RPC, event) để Web UI dùng sau, nhưng không sửa `packages/web-ui`, `packages/vscode`.
- Đóng gói hay ghim 9router-acp vào core. Đây là agent tuỳ chỉnh do người dùng tự cài.
- Bảng giá theo model để tính chi phí chính xác (xem §8).
- Gợi ý bằng một lượt gọi LLM riêng ngoài run `plan`.

**Điều không được xảy ra (sai dù “chạy được”)**
- Orchestra chạy một model khác với model đã ghi cho run mà không ghi lại.
- Orchestra đọc, sao chép hay lưu API key / cấu hình của 9router (`%APPDATA%\9router-acp\config.json`). 9router-acp tự giữ cấu hình của nó.
- File cấu hình quyền của harness (`.claude/settings.local.json`) bị ghi vào worktree rồi bị commit theo.

## 3. Cấu hình

### 3.1. Khai báo agent 9router (cấu hình người dùng)

9router-acp được khai báo như agent tuỳ chỉnh trong `~/.orchestra/config.json`. Khai báo ở tầng repo vẫn theo luật `trust.json` hiện có.

```json
{
  "version": 1,
  "agents": {
    "9router": {
      "transport": "acp",
      "command": "node",
      "args": ["C:\\Users\\kuon\\code\\9router-acp\\dist\\cli.js"],
      "roles": ["planner", "implementer", "reviewer"],
      "maxConcurrent": 2,
      "model": "ds/deepseek-v4-flash",
      "modelTiers": {
        "cx/gpt-6-luna": { "tier": "quality" },
        "gemini/gemini-3.8-flash": { "tier": "balanced" },
        "ds/deepseek-v4-flash": { "tier": "fast", "provider": "deepseek" }
      },
      "modelByKind": {
        "plan": "cx/gpt-6-luna"
      }
    }
  }
}
```

### 3.2. Trường mới trong `config.v1` (`agents.<id>`)

Đây là phần mở rộng ngoài spec. Spec §12 chỉ có `agents.<id>.model`. Các trường đều tuỳ chọn và tương thích ngược. Ghi một dòng vào `docs/decisions.md`.

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `model` (đã có) | string | Model mặc định của agent. Không đặt thì dùng mặc định của chính agent. |
| `modelTiers` | `{ [modelId]: { tier: "quality" \| "balanced" \| "fast", provider?: string } }` | Danh mục model được phép **tự gợi ý**, kèm hạng. `provider` ghi đè việc suy ra từ tiền tố. |
| `modelByKind` | `{ plan?, implement?, review?, fix?, integrate_fix?: string }` | Model ghim theo loại việc ở tầng cấu hình. |

Luật “repo chỉ được siết chặt” (`config/tighten.ts`): ba trường này không liên quan tới quyền, nên tầng repo được phép đặt. Nhưng `command/args/env` của agent khai ở repo vẫn cần trust như hiện nay.

### 3.3. Bật tự gợi ý theo từng agent (người dùng đã quyết)

**Tự gợi ý (mức 4, §4–§5) chỉ bật cho agent có khai báo `modelTiers`.** Agent không khai báo `modelTiers`, trong đó có `claude` và `codex` mặc định, vẫn chạy như hiện nay. Với các agent này:
- Không bao giờ được tự đổi model.
- Chỉ dùng được mức 1 (ghim lúc tạo task), mức 3 (`modelByKind`) và mức 5 (`model`), là những chỗ người dùng tự ghi. Mức 2 (`preferredModel` của planner) cũng bị bỏ qua, và danh sách “Model đang dùng được” gửi cho planner không liệt kê chúng.
- Cặp review chéo của chúng là `(agentId, model đã cấu hình hoặc NULL)`. Vì thế `claude` review `claude` vẫn bị chặn như trước, trừ khi người dùng tự ghim hai model khác nhau.

### 3.4. Bảng hạng mặc định (quyết định của mình)

Chỉ dùng **bên trong agent đã bật** (có `modelTiers`). Khi một model agent báo về không có trong `modelTiers`, core xếp hạng nó theo bảng mẫu tên trong `agents/model-catalog.ts`. Thứ tự khớp từ trên xuống, mẫu đầu tiên khớp thắng:

| Mẫu (glob, không phân biệt hoa thường) | Hạng |
|---|---|
| `*flash-lite*`, `*haiku*`, `*-mini*`, `*nano*` | fast |
| `*opus*`, `*-pro*`, `*gpt-6-luna*` | quality |
| `*sonnet*`, `*flash*` | balanced |

Model không khớp mẫu nào và không có trong `modelTiers` thì **không được tự gợi ý**, chỉ dùng được khi người dùng chọn tay.

**Nhà cung cấp** của một cặp (agent, model) được xác định theo thứ tự:
1. `modelTiers[model].provider`.
2. Tiền tố model: `cx`→openai, `cc`→anthropic, `ds`→deepseek, `gemini`→google, `qw`→alibaba. Tiền tố lạ thì chính tiền tố là provider.
3. Nếu không có model: dùng `providerOf(agentId)` hiện có.

## 4. Thứ tự quyết định model cho một run

Mỗi run cần một cặp `(agentId, model)`. Agent vẫn do Scheduler/ReviewEngine chọn như hiện nay (§6 nói phần thay đổi cho reviewer). Model chọn theo thứ tự sau. Mức đầu tiên có giá trị thắng:

| # | Nguồn (`modelSource`) | Từ đâu | Được tự đổi khi lỗi? |
|---|---|---|---|
| 1 | `task` | Người dùng chỉ định lúc tạo task cho loại việc này | **Không**. Lỗi thì run thất bại với lý do rõ ràng. |
| 2 | `plan` | `subtasks[].preferredModel` trong plan đã duyệt | Có |
| 3 | `config` | `agents.<id>.modelByKind[kind]` | Có |
| 4 | `auto` | Gợi ý theo độ phức tạp (§5) | Có |
| 5 | `default` | `agents.<id>.model`, hoặc không đặt gì (mặc định của agent) | Có |

Mức 1 có thể ghim cả agent (cú pháp `agent:model`, §7). Khi đó agent đó thay cho lựa chọn của Scheduler đối với loại việc này. Agent đó phải có vai trò tương ứng, nếu không thì `task.create` trả lỗi `InvalidParams`.

**Va chạm giữa model ghim và luật sẵn có**: `task.create` kiểm tra và trả lỗi `InvalidParams`, không âm thầm bỏ qua.
- `all` chỉ áp cho `plan`, `implement`, `fix`, `integrate_fix`, **không áp cho `review`**. Muốn ghim review thì ghi riêng `review=`.
- Khi `requireDifferentReviewer` bật, cặp ghim của `review` không được trùng cặp ghim của `implement`. Trùng thì `task.create` báo lỗi.
- `fix` luôn chạy trên agent và worktree của implementer (như `startFix` hiện nay). Vì thế ghim `fix` chỉ nhận model, không nhận phần `agent:`. Model đó áp cho agent đã implement subtask. Nếu agent ấy không có model này thì run lỗi `model_unavailable` theo luật mức 1.

**`preferredModel` (mức 2)** chỉ áp cho `implement` và `fix` (từ lần nâng hạng ở §5.2 trở đi thì dùng model đã nâng). Mức này **không bao giờ áp cho `review`**. Đây là gợi ý mềm:
- Khi chọn implementer, Scheduler ưu tiên agent đang khoẻ, còn chỗ và có model đó trong danh sách, giống cách nó ưu tiên `preferredAgent`. Nếu `preferredAgent` cũng được đặt thì `preferredAgent` thắng.
- Nếu agent được chọn không có model đó, bỏ qua mức 2, ghi `modelSource` theo mức thấp hơn được dùng, và phát cảnh báo trong payload `run.started` (`ignoredPreferredModel`).

Model được chọn phải nằm trong danh sách model agent báo về (§6.1), trừ khi agent không báo danh sách nào. Mức 2–5 bỏ qua model đang trong thời gian nghỉ (cooldown, §6.3).

## 5. Tự gợi ý theo độ phức tạp

### 5.1. Planner chấm độ phức tạp

- `plan.v1` thêm hai trường tuỳ chọn cho mỗi subtask:
  - `complexity`: `"low" | "medium" | "high"`.
  - `preferredModel`: string.
- Trường `size` (S/M/L) có sẵn giữ nguyên nghĩa “khối lượng”. `complexity` là “độ khó”: một thay đổi nhỏ nhưng khó vẫn là `high`.
- File task của run `plan` (`ORCHESTRA_TASK.md`, do ContextBuilder sinh) có thêm mục **“Model đang dùng được”**. Mục này liệt kê, cho từng agent có vai trò implementer/reviewer: model, hạng, nhà cung cấp. Bỏ các model đang cooldown.
- Prompt `plan` yêu cầu planner điền `complexity` cho mọi subtask. Chỉ điền `preferredModel` khi có lý do cụ thể, và chỉ được chọn model trong danh sách trên.
- `plan-validate.ts`: `preferredModel` không có trong danh sách thì **xoá đi và ghi cảnh báo** vào payload `plan.proposed` (giống cách ghi cảnh báo chồng lấn), không làm plan hỏng. Thiếu `complexity` thì coi là `medium`.

### 5.2. Ánh xạ sang hạng model

| Loại việc | Hạng mục tiêu |
|---|---|
| `plan` | `quality` (lúc lập kế hoạch chưa biết độ phức tạp; plan sai thì tốn nhất) |
| `implement` | `high`→quality, `medium`→balanced, `low`→fast |
| `review` | như implement của subtask đó, **tối thiểu `balanced`** |
| `fix` | giữ đúng model của lần implement/fix trước; từ lần bị trả về thứ hai (`review_round >= 2`) hoặc khi xung đột gộp lần hai thì nâng một hạng |
| `integrate_fix` | `quality` |

### 5.3. Từ hạng ra model

Gom các model của agent đã chọn có đúng hạng mục tiêu, bỏ model đang cooldown, rồi sắp xếp:
1. Với `review`: model có nhà cung cấp **khác** nhà cung cấp của lần implement gần nhất xếp trước.
2. Ít run đang chạy trên model đó hơn xếp trước, để rải tải.
3. Thứ tự khai báo trong `modelTiers`, rồi tới thứ tự khớp bảng mặc định.

Không còn model nào ở hạng mục tiêu thì thử lần lượt hạng cao hơn, rồi tới hạng thấp hơn. Hết sạch thì dùng mức 5 (`default`).

## 6. Thay đổi trong core

### 6.1. Áp model vào session (`agents/acp/acp-session.ts`, `acp-adapter.ts`)

- Sau `session/new`, đọc `configOptions` trong kết quả. Lưu danh sách lựa chọn của option có `category: "model"` (dự phòng: `id: "model"`). Luôn dùng thuộc tính `value` làm định danh, không dùng `name`, vì 9router-acp có thể gán nhãn sai.
- Khi `SessionOptions.model` có giá trị:
  - Gửi `session/set_config_option` với `{ configId: <id của option model>, value: model }`.
  - Sau đó **bắt buộc** kiểm `currentValue === model` trong phản hồi, vì adapter có thể tự khớp gần đúng sang model khác.
  - Lệch thì kết thúc run lỗi `model_mismatch` (ghi cả hai giá trị).
  - Lỗi JSON-RPC thì kết thúc run lỗi `model_unavailable`, kèm `error.data.details`.
  - Agent không có option model thì báo lỗi `model_unsupported`.
- `SessionOptions.model` để trống thì không gửi gì, giữ hành vi hiện tại. Run vẫn ghi lại model **thực tế**, là `currentValue` của option model sau `session/new`:
  - Giá trị là `default` hoặc không đọc được: `runs.model` để `NULL`.
  - Provider khi đó là `providerOf(agentId)`.
  - Luật “giữ model” của `fix` khi đó nghĩa là cũng không gửi model.
- **Harness tự đổi model giữa run** (ví dụ claude-agent-acp chuyển model khi bị từ chối, gửi `config_option_update` với option model):
  - Không làm hỏng run.
  - Ghi event `run.model_changed { from, to, reason: "agent" }`.
  - Cập nhật `runs.model` thành model sau cùng.
  - `runs.model_requested` giữ model Orchestra đã yêu cầu.
  - CLI in rõ dòng đổi model.
  - Như vậy vẫn đúng yêu cầu “không âm thầm”.
- **Bỏ qua phần lặp lại của chính lệnh đặt model.** claude-agent-acp (`updateConfigOption`) gửi `config_option_update` ngay sau khi xử lý `session/set_config_option` của Orchestra, và thông báo này có thể tới trước phản hồi. Vì vậy phải ghi nhận model “đã biết” bằng model đang yêu cầu **trước khi** gửi lệnh đặt. Một `config_option_update` mang đúng giá trị đó không tạo `run.model_changed`.
- `session/set_config_option` của 9router-acp **gọi upstream thật** để xác nhận model, nên tốn một request nhỏ. Khi lỗi, nó trả chi tiết ở `error.data.details`, và 9router đặt cooldown phía server. Phát hiện này đến từ spike của 9router-acp, §4 trong spec của repo đó.
- ACP SDK đang ghim (`@agentclientprotocol/sdk@2.0.2`) đã có `session/set_config_option`. Không dùng `session/set_model` (unstable).

### 6.2. Danh sách model và health (`agents/registry.ts`)

- Health probe hiện đã gọi `session/new`. Lấy luôn danh sách model từ `configOptions` và lưu vào health cache: `HealthStatus.models?: string[]`.
- `agents.list` (RPC) và `AgentInfo` trả thêm `models: { id, tier?, provider, cooldownUntil? }[]`.
- Probe **không** thử từng model, vì việc đó tốn tiền. Model chết chỉ lộ ra khi run thật lỗi và được xử lý ở §6.3.
- Hành vi khởi động của 9router-acp mà health và tài liệu phải phản ánh (đã đọc `src/launcher.ts`, `src/config.ts` của repo đó):
  - Chưa có config: nếu không có `config.json` và cũng không có env `NINEROUTER_BASE_URL` + `NINEROUTER_DEFAULT_MODEL`, mà stdin không phải TTY (trường hợp Orchestra spawn), thì 9router-acp **thoát mã 1 ngay** với thông báo `Run "9router-acp --init" in a terminal to configure.` Nó không treo. Health trả `detail` kèm `stderrTail`, trong đó có câu này.
  - Mỗi lần spawn, 9router-acp gọi `GET /v1/models` (timeout 10 s).
    - Gọi lỗi mà đã có danh sách lưu từ lần trước: dùng tạm danh sách cũ và cảnh báo trên stderr. Lúc đó model nào thực ra đã chết sẽ lộ ra ở `model_unavailable`.
    - Gọi lỗi mà chưa có danh sách: thoát mã 1.
    - Thời gian khởi động vì thế có thể dài thêm tới khoảng 10 s khi 9router không phản hồi.
  - Model mặc định của 9router-acp (`defaultModel`) không còn trong danh sách của 9router: 9router-acp **từ chối khởi động**. Toàn bộ agent khi đó bị coi là không sẵn sàng, dù các model khác vẫn dùng được. Tài liệu hướng dẫn cách sửa: đổi `defaultModel` bằng `--init` hoặc env `NINEROUTER_DEFAULT_MODEL` trong `agents.<id>.env`.
  - Danh sách model của picker là `availableModels` trong `<NINEROUTER_ACP_HOME>/claude/settings.json`, cộng mục `default`. Picker cũng đọc `<cwd>/.claude/settings.json` và `<cwd>/.claude/settings.local.json`, nên repo đích có các file này có thể làm danh sách model trong worktree khác với lúc probe.
  - `agents.<id>.env` là cách hợp lệ để chỉnh 9router-acp theo agent (ví dụ `NINEROUTER_BACKGROUND_MODEL`) mà Orchestra không cần đọc config của nó. **Không** đặt `NINEROUTER_API_KEY` trong config Orchestra, vì config có thể nằm trong repo.

### 6.3. Model lỗi và cooldown (`orchestrator/engine.ts`, `review-engine.ts`)

- Lỗi khi đặt model (`model_unavailable`, `model_mismatch`), hoặc run kết thúc với dấu hiệu rate limit hay lỗi upstream (`rate limit|429|quota|503|overloaded`, mở rộng từ regex rate-limit hiện có):
  - Đưa cặp `(agentId, model)` vào cooldown trong bộ nhớ của core, mặc định 10 phút, chỉnh được bằng `limits.modelCooldownSec`.
  - Nếu model có nguồn từ mức 2–5: chạy lại ngay với model kế tiếp theo §5.3. Run mới có `fallbackFrom: <runId cũ>`. Lần chuyển này không tính vào số lần retry của subtask.
  - Tối đa 3 lần chuyển model cho mỗi khoá `(taskId, subtaskId | null, kind)`. Quá thì áp dụng luồng lỗi hiện có (chờ 30/60/120 s, giao agent khác).
  - Khi luồng hiện có giao sang agent khác, model được chọn lại từ đầu theo §4–§5 cho agent mới, nhưng **bộ đếm không reset**, để chặn chi phí chạy vòng.
  - Áp dụng cho cả run `plan` (`planner.ts`, khoá có `subtaskId = null`) và `integrate_fix` (`integrator.ts`), không chỉ engine và review.
  - Nếu nguồn là `task` (người dùng ghim): không đổi model. Dùng luồng rate-limit/lỗi hiện có (chờ, rồi `blocked` với lý do `model_unavailable`). Người dùng xử lý bằng `subtask.retry` hoặc `subtask.reassign`.
- `model_unsupported` không phải lỗi tạm thời, nên không đặt cooldown. Đi thẳng vào luồng lỗi.

### 6.4. Review chéo theo cặp agent + model (`orchestrator/scheduler.ts`)

- `pickReviewer` trả `{ agentId, model }` thay vì chỉ `agentId`.
- `requireDifferentReviewer`: reviewer phải khác implementer **theo cặp** `(agentId, model)`. Cùng agent 9router nhưng khác model là hợp lệ.
- Ưu tiên khác nhà cung cấp theo `providerOf(agentId, model)` (§3.4), thay cho `providerOf(agentId)`.
- Ứng viên reviewer: mỗi agent có vai trò reviewer, ghép với các model của nó theo §5 (hạng `review`). Agent không có danh sách model thì là một ứng viên với model mặc định.
- `exclude` (reviewer đã thử) đổi sang danh sách cặp.

### 6.5. Quyền: không bao giờ trả `allow_always` cho agent (`policy/permission-broker.ts`)

- Khi người dùng chọn tuỳ chọn `allow_always`, broker vẫn ghi lệnh vào allowlist trong bộ nhớ của task như hiện nay. Nhưng câu trả lời gửi cho agent là option `allow_once` của chính request đó. Không có `allow_once` thì gửi `allow_always` như cũ và ghi cảnh báo.
- Lý do: claude-agent-acp, và vì thế cả 9router-acp, ghi `allow_always` vào file cấu hình quyền trong cwd (worktree), rồi `commitAll` commit file đó. Thay đổi này áp dụng cho mọi agent.
- Lớp bảo vệ thứ hai: thêm `.claude/settings.local.json` vào danh sách exclude của worktree trong `WorkspaceManager`.

### 6.6. Lưu trữ (migration `007`)

- `runs.model TEXT` (model thực tế sau cùng), `runs.model_requested TEXT` và `runs.model_source TEXT`.
- `tasks.models_json TEXT`: phần người dùng chỉ định lúc tạo task (mức 1), dạng `{ [kind]: { agent?: string, model: string } }`.
- `complexity` và `preferredModel` nằm trong body plan (bảng `plans`). Có cần tách cột trong `subtasks` hay không là việc của người làm.
- Cooldown chỉ nằm trong bộ nhớ, mất khi core khởi động lại. Chấp nhận được.

### 6.7. Event và RPC

- `run.started` payload thêm `model`, `modelSource`, và `fallbackFrom` nếu có.
- `task.create` params thêm `models?: Partial<Record<RunKind, { agent?: string; model: string }>>`. Kiểm tra lúc tạo:
  - Agent tồn tại và có vai trò phù hợp.
  - Nếu health đã biết danh sách model thì model phải có trong đó. Chưa biết thì chấp nhận, rồi kiểm khi chạy.
  - Không ghi agent thì model phải thuộc **đúng một** agent (theo danh sách health hoặc `modelTiers`), không thì báo lỗi mơ hồ.
- `task.get` trả kèm `models` của task, và `model`/`modelSource` của từng run.

## 7. CLI và MCP

**CLI `orchestra run`**
- Cờ lặp lại được `--model <kind>=[<agent>:]<model>`. Ví dụ: `--model plan=9router:cx/gpt-6-luna --model implement=ds/deepseek-v4-flash`.
- `kind` thuộc `plan|implement|review|fix|integrate_fix`. Riêng `all` áp cho mọi loại chưa chỉ định.
- Tách `agent:` ở dấu `:` **đầu tiên**, và chỉ khi phần trước là id agent có thật. Model id của 9router không chứa `:`.
- Bảng plan trong CLI thêm cột `complexity`, `hạng` (theo §5.2) và `model`. Cột `model` chỉ có giá trị khi model đã xác định trước lúc chạy (mức 1, `preferredModel` hoặc `modelByKind`), kèm nguồn; còn lại ghi `auto (<hạng>)`. Model cụ thể của mức 4 chỉ quyết định lúc chạy, khi đã biết agent. Dữ liệu RPC/MCP đi theo đúng dạng này: `{ complexity, tier, model?, modelSource? }` cho mỗi subtask. Luồng sửa plan bằng `$EDITOR` hiện có cho phép sửa `complexity`/`preferredModel`.
- Dòng hoạt động in model của mỗi run khi bắt đầu, ví dụ `run implement S1 · 9router · ds/deepseek-v4-flash (auto)`, và in rõ khi chuyển model.
- `orchestra agents` in danh sách model, hạng, nhà cung cấp, cooldown.

**MCP**
- `orchestra_create_task` thêm tham số `models` (object như RPC).
- `orchestra_get_plan` hiện `complexity` và model gợi ý.
- `orchestra_get_status` hiện model của các run đang chạy.
- `orchestra_list_agents` hiện danh sách model.

## 8. Giới hạn đã biết

- **Chi phí:** 9router-acp báo chi phí qua harness Claude Code. Với model không phải Anthropic, con số có thể sai. Lần này vẫn ghi chi phí như được báo, kèm `model` trên run. Tài liệu ghi rõ ngân sách task không đáng tin khi dùng 9router.
- **Đổi model giữa phiên** làm mất prompt cache phía provider. Thiết kế này đặt model một lần ngay sau `session/new`, nên không gặp vấn đề, trừ khi chạy lại `fix` trên cùng session (hiện không có).
- Nhãn `name` của một số model trong 9router-acp có thể sai. Orchestra chỉ dùng `value`.
- **Model chạy nền không do Orchestra chọn.**
  - 9router-acp gán `ANTHROPIC_DEFAULT_HAIKU_MODEL` và `ANTHROPIC_SMALL_FAST_MODEL` bằng `backgroundModel` trong config của nó, nên các việc nền của Claude Code chạy trên model đó. Việc nền gồm subagent dùng haiku, đặt tiêu đề, tóm tắt…
  - Nghĩa là “mỗi run một model” chỉ đúng với model chính của session.
  - Muốn đổi model nền theo agent thì đặt `NINEROUTER_BACKGROUND_MODEL` trong `agents.<id>.env`. Đổi theo từng run thì cần 9router-acp hỗ trợ thêm (xem `docs/handover-ms.md` §3.6).
  - `usage_update` của claude-agent-acp có `_meta["_claude/model"]` cho biết model thật của phần usage đó. Lần này Orchestra **không** dùng giá trị này để phát `run.model_changed`, vì usage của việc nền sẽ gây báo nhầm. Chỉ ghi nguyên vào transcript.
- **Combo của 9router** xuất hiện trong `/v1/models` như id bình thường (`owned_by: "combo"`, chưa kiểm chứng thật). Bảng mẫu §3.4 không nhận ra combo, nên combo chỉ được tự gợi ý khi khai báo trong `modelTiers`.
- Mọi agent 9router-acp chạy cùng lúc dùng chung một server và một key, và chung file danh sách model. Mỗi lần spawn ghi lại file đó nếu danh sách đổi (ghi nguyên tử). Chạy song song nhiều run vẫn an toàn.

## 9. Kiểm thử và tài liệu

- **mock-agent:** kịch bản có thể khai báo `models` (danh sách trả trong `configOptions`), `failModels` (lỗi khi set), `fuzzyModels` (trả `currentValue` khác), và `rateLimitModels` (run kết thúc với lỗi 429).
- **Unit test:**
  - Bảng ưu tiên §4.
  - Ánh xạ §5.2 và sắp xếp §5.3.
  - Bảng hạng mặc định §3.4 và `providerOf(agent, model)`.
  - `pickReviewer` theo cặp.
  - Broker đổi `allow_always` → `allow_once`.
  - AcpSession: đặt model, lệch, lỗi, không hỗ trợ.
  - `plan-validate` xoá `preferredModel` lạ.
  - Parser cờ `--model`.
- **E2E (mock):**
  - Task có `--model` theo loại việc: mọi run có model và nguồn đúng.
  - Một agent hai model: implement và review cùng agent, khác model, review được chấp nhận.
  - Model gợi ý bị 429: chuyển model và ghi `fallbackFrom`.
  - Model ghim bị lỗi: subtask `blocked`.
- **Smoke với 9router thật:** chỉ chạy khi người dùng cho phép, trên `e2e/fixtures/sample-repo`. Không sao chép config hay khóa của 9router; 9router-acp tự đọc config của nó.
- **Tài liệu:**
  - `docs/decisions.md`: các trường config mới, bảng hạng mặc định, đổi `allow_always`, reviewer theo cặp.
  - Hướng dẫn khai báo 9router: chạy `9router-acp --init` trong terminal trước (spawn không tương tác sẽ thoát mã 1 nếu chưa có config), chạy `npm run build` để có `dist/cli.js`, rồi tới cấu hình §3.1. Ghi thêm các hành vi khởi động ở §6.2 và giới hạn ở §8.

## 10. Phần người làm tự quyết

- Tên file và module cụ thể (ví dụ `orchestrator/model-selector.ts`).
- Có tách cột `subtasks.complexity` hay không.
- Cách render cột model trong CLI.
- Danh sách mẫu chính xác cho regex nhận diện lỗi upstream.

## 11. Các lựa chọn mình tự đưa ra (người dùng chưa duyệt từng mục)

- Làm chung cho mọi agent chọn được model, không riêng 9router. Tự gợi ý thì chỉ bật cho agent có `modelTiers` (người dùng đã quyết, §3.3).
- Tên trường `modelTiers`, `modelByKind`, `complexity`, `preferredModel`. Bảng hạng mặc định §3.4.
- Model do người dùng ghim lúc tạo task thì **không** tự đổi khi lỗi.
- `review` tối thiểu hạng `balanced`; `fix` nâng hạng từ vòng thứ hai.
- Cooldown 10 phút trong bộ nhớ; tối đa 3 lần chuyển model cho mỗi subtask và mỗi loại việc.
- Đổi `allow_always` thành `allow_once` cho mọi agent, và exclude `.claude/settings.local.json`.
- 9router-acp khai báo trong config người dùng, không đóng gói vào core.
- `all` không áp cho `review`; ghim `fix` chỉ nhận model; va chạm với luật review chéo thì `task.create` báo lỗi.
- `preferredModel` chỉ áp cho `implement`/`fix`, là gợi ý mềm, `preferredAgent` thắng nếu cả hai cùng có.
- Chuyển model khi lỗi áp cho mọi loại run kể cả `plan` và `integrate_fix`; bộ đếm không reset khi đổi agent.
- Harness tự đổi model giữa run thì ghi lại và cho chạy tiếp, không làm hỏng run.
- Cột model trong bảng plan chỉ hiện model đã xác định trước; còn lại hiện `auto (<hạng>)`.
