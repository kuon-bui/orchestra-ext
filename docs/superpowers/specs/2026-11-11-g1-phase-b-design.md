# Thiết kế: giai đoạn B trước G1 thật (quyền của Codex, `2>&1`, model mặc định vừa lỗi)

Ngày: 2026-11-11 · Trạng thái: chờ duyệt

Bối cảnh: `docs/handover-g1.md` §4, `docs/handover-ms.md` §2.2.1 và §2.2.4. Giai đoạn B phải xong trước **mọi** lần chạy agent thật ở giai đoạn D.

## 1. Mục đích

Lần chạy G1 thật ngày 2026-11-04 lộ ra ba lỗi. Mỗi lỗi đều làm bằng chứng G1 sai hoặc làm lần chạy bị kẹt:

1. **Codex bỏ qua PermissionBroker.** Bảng `permission_requests` không có dòng nào của Codex. Nguyên nhân: codex-acp 2.5.0 mặc định ở mode `agent`. Ở mode đó Guardian của Codex tự duyệt thay người dùng, và Orchestra không hề đặt mode.
2. **`npm test 2>&1` bị hỏi quyền.** `2>&1` bị tính là cú pháp shell, nên lệnh không khớp `allowCommands`. Chạy không TTY thì bị từ chối ngay. Chạy qua MCP thì bị từ chối sau 120 s.
3. **Chuyển model chạy lại đúng model vừa lỗi.** Khi model vừa lỗi chính là model mặc định của agent và không còn model nào khác, bộ chọn trả "dùng mặc định". Agent chạy lại đúng model đó ngay, và lần chạy này bị tính là một lần đổi model.

## 2. Mục tiêu, ngoài phạm vi, điều không được xảy ra

**Mục tiêu**
- Mỗi lần Codex xin quyền đều đi qua PermissionBroker và được ghi vào `permission_requests`.
- `npm test 2>&1` (và mọi lệnh trong allowlist có thêm `2>&1`) được tự cho phép như lệnh gốc, kể cả khi Codex bọc nó trong `pwsh -Command '…'`.
- Không lần "đổi model" nào chạy lại một model đã lỗi trong cùng luồng.

**Ngoài phạm vi**
- Bắt Codex hỏi Orchestra trước **mọi** lệnh. Người dùng chấp nhận để Codex tự chạy những gì sandbox của nó cho phép (xem §3.2).
- Đổi hành vi quyền của Claude và của 9router-acp (bọc claude-agent-acp).
- Viết lại script G1 (giai đoạn C) và chạy agent thật (giai đoạn D).
- `packages/web-ui`, `packages/vscode` (P2 đang dừng).

**Không được xảy ra**
- Một run Codex chạy ở mode `agent` hoặc `agent-full-access`, kể cả khi đặt mode thất bại. Đặt mode lỗi thì không chạy run đó.
- Một lệnh có ghi ra file, pipe, nối lệnh hay thay thế lệnh được tự cho phép chỉ vì nó chứa `2>&1`.
- Test gọi agent thật hay mạng.

## 3. Codex qua PermissionBroker (handover-g1 §4.1)

### 3.1. Đã biết về codex-acp 2.5.0

Nguồn: `node_modules/.pnpm/@agentclientprotocol+codex-acp@2.5.0/.../dist/index.js`.

- Có 4 mode. Mặc định là `agent`, hoặc giá trị của biến môi trường `INITIAL_AGENT_MODE`:

  | Mode | Ai duyệt | Sandbox |
  |---|---|---|
  | `read-only` | client ACP (Orchestra) | chỉ đọc, không mạng |
  | `workspace-write` | client ACP | ghi trong workspace, không mạng |
  | `agent` (mặc định) | Guardian của Codex | ghi trong workspace, không mạng |
  | `agent-full-access` | không hỏi | không sandbox |

- Mode được quảng bá như một **config option** có `id: "mode"`, `category: "mode"`, `currentValue: <mode>`. Đây cùng cơ chế mà Orchestra đang dùng để đổi model (`applyModel`, `acp-session.ts`).
- `session/set_config_option` với `configId: "mode"` gọi `applyModeChange`. Response trả lại đủ `configOptions`, có `currentValue` mới của mode.
- Cũng có `session/set_mode`. Nhưng codex-acp ghi rõ ACP v2 đã bỏ API modes, và mode thay đổi được báo qua `config_option_update`.

### 3.2. Quyết định

- **Người dùng chốt:** Codex tự chạy những lệnh mà sandbox của nó cho phép, không hỏi Orchestra. Điều đó không tính là thất bại của G1. `allowCommands`/`denyCommands` chỉ áp lên các lệnh Codex xin chạy vượt sandbox. Giới hạn này được ghi vào `docs/decisions.md`.
- **Ánh xạ sang mode của Codex theo chế độ quyền thực tế của run** (`ctx.permissionMode ?? permissionModeOf(mode, defaultMode)`, đúng giá trị mà broker dùng), không theo `SessionMode`:

  | Chế độ quyền của run | Mode Codex |
  |---|---|
  | `read_only` (reviewer, planner, hoặc `permissions.defaultMode: read_only`) | `read-only` |
  | `ask`, `allow_listed` | `workspace-write` |

  Không bao giờ dùng `agent` hay `agent-full-access`. (*Quyết định của mình*, theo handover-g1 §4.1 câu 1: nếu `defaultMode` là `read_only` mà Codex chạy `workspace-write`, Codex vẫn ghi file trong sandbox dù broker coi run là chỉ đọc.)
- **Cách đặt mode:** gửi `session/set_config_option` với `configId` là id của option có `category: "mode"`, ngay sau `session/new` hoặc `session/load`. Đặt mode trước model. Sau đó đọc `currentValue` trong response, giống cách `applyModel` kiểm model (*quyết định của mình:* dùng config option chứ không dùng `session/set_mode`, vì đây là đường mà codex-acp bảo đảm ở cả ACP v1 và v2, lại cùng cơ chế với model).
- **Kiểm lại:** nếu agent không có option mode, request lỗi, hoặc `currentValue` khác mode đã xin, thì **không chạy run**. Không âm thầm chạy ở mode mặc định.
  - Ném `OrchestraError(AgentUnavailable, 'mode_unavailable', …)`.
  - Thêm `mode_unavailable` vào `CANNOT_LAUNCH` (`orchestrator/run-outcome.ts`). Như vậy run có kết cục `unavailable`: agent bị `markUnavailable`, và subtask chuyển cho agent khác theo đường có sẵn. Hôm nay mọi lý do `AgentUnavailable` khác `command_not_found`/`spawn_failed` đều thành `failed` rồi thử lại, nên phải thêm vào. Đặt mode lỗi là lỗi cấu hình hoặc phiên bản, thử lại cũng không khỏi (*quyết định của mình*).
- **Chỉ áp cho agent khai báo cần đặt mode.** Thêm vào `AgentConfigV1` một trường tuỳ chọn ánh xạ chế độ quyền → giá trị mode của agent (*tên trường để builder chọn, ví dụ* `sessionModes`).
  - Codex built-in có sẵn ánh xạ ở bảng trên, ở cả `builtinAgents()` (`agents/registry.ts`) và `DEFAULT_CONFIG` (`config/defaults.ts`).
  - Agent không khai báo (Claude, 9router-acp) giữ nguyên như hôm nay: không gửi gì về mode.
  - Cập nhật `config.v1.json` để schema nhận trường mới.
- **Trường ánh xạ là trường cần trust** (*quyết định của mình*). Thêm nó vào `agentRequiresTrust` (`config/trust.ts`) và vào hash trust, cùng `command`/`args`/`env`. Nếu không, một file `.orchestra/orchestra.config.json` chưa được trust có thể đặt `edit: "agent-full-access"`.
- **Validation từ chối** hai giá trị `agent` và `agent-full-access` trong trường này ở mọi lớp config.
- Một Codex cấu hình dưới id khác mà không có trường này thì vẫn chạy ở mode `agent`. Ghi rõ trong `docs/usage-*.md` và `decisions.md` rằng agent codex-acp tự cấu hình phải khai báo ánh xạ.
- Quyết định này **thay** dòng trong `decisions.md` (P0.7) nói "`mode`/`model` không gửi cho agent". Model đã được gửi từ MS.3. Sửa dòng đó hoặc thêm dòng mới ghi rõ là đã thay.

### 3.3. Reviewer ở `read-only` trả kết quả

- Không cần đường ghi riêng. Trong run `read_only`, broker đã từ chối mọi `fs_write` (`permission-broker.ts`, `explain`), kể cả `ORCHESTRA_RESULT.json`. Prompt của reviewer đã dặn: không ghi được file thì kết thúc bằng JSON trong tin nhắn cuối (`context-builder.ts`). `extractResult` đọc tin nhắn cuối khi không có file.
- Spec này **không** mở quyền ghi `ORCHESTRA_RESULT.json` cho run `read_only`.
- Cần một test: reviewer Codex (mock) ở `read-only` xin ghi file, bị từ chối, rồi trả `review.v1` trong tin nhắn cuối. Review được áp đúng, và có dòng `permission_requests` với quyết định `reject`.

### 3.4. Mock-agent

- Scenario có thêm khai báo mode tuỳ chọn: các giá trị mode và mode mặc định. Khi có khai báo, `session/new` trả thêm option `{ id: "mode", category: "mode", currentValue, options }`. Mock không có `session/load`, và core hiện không gửi `resumeSessionId`. Đường `loadSession` của core vẫn phải đặt mode, nhưng test bằng unit test của `acp-session`.
- `session/set_config_option` (cả cho `model` lẫn `mode`) trả **đủ** `configOptions` của session, như codex-acp. Hôm nay mock chỉ trả option vừa đổi. Nếu giữ vậy, response đặt mode thiếu option model, mà `applyModel`/`extractModelOptions` lại dựa vào option model có mặt trong response.
- Mock ghi mọi request nhận được ra stderr như hiện nay, nên test đọc được `set_config_option` của mode.
- Cần ít nhất một cách cho mock từ chối hoặc "nhận nhưng không đổi" mode, để test nhánh `mode_unavailable`.

## 4. `2>&1` trong lệnh được phép (handover-g1 §4.2)

**Người dùng chốt:** coi `2>&1` như không có. `npm test 2>&1` được tự cho phép giống `npm test`. Ghi ra file (`> out.txt`, `2> err.txt`, `&> f`), pipe (`| tee`), nối lệnh (`&&`, `;`) và thay thế lệnh (`$(…)`, backtick) vẫn phải hỏi như hiện nay.

- *Quyết định của mình:* `1>&2` và `>&2` cũng được bỏ qua, vì chúng chỉ chuyển giữa hai luồng output, không ghi ra file. Chỉ nhận đúng dạng `[1|2]>&[1|2]`. Đó phải là một từ đứng riêng, nằm ngoài dấu nháy. `>&file`, `2>&3` và các dạng khác vẫn tính là cú pháp shell.
- Chỗ sửa: nhánh `terminal` của `explain` (`policy/permission-broker.ts`). Bỏ các từ chuyển luồng đó khỏi lệnh **chỉ khi** so với `allowCommands` và kiểm `hasShellSyntax` (`policy/command-match.ts`).
- Kiểm `denyCommands` và lệnh mạng vẫn chạy trên lệnh **gốc**. Lệnh ghi vào `permission_requests` và hiển thị cho người dùng cũng là lệnh gốc.
- Lệnh của Claude (claude-agent-acp 0.95.0) đến qua `session/request_permission` (tool PowerShell/Bash, `rawInput.command`), không qua `terminal/create`. Test của Claude dùng dạng `request_permission` đó. Vì sửa ở `explain`, cả hai đường đều được áp như nhau.
- *Quyết định của mình:* áp cùng quy tắc ở hai chỗ khác cũng so lệnh với danh sách:
  - lệnh `verify` của plan được tự duyệt (`decideVerify`/`explainVerify`);
  - tập `allow_always` của task (so trên lệnh đã bỏ `2>&1`).
### 4.1. Bóc lớp shell bọc ngoài (lệnh của Codex trên Windows)

**Người dùng chốt:** đưa vào giai đoạn B.

- Trên Windows, Codex gửi lệnh dạng `"…\pwsh.exe" -Command 'npm test 2>&1'`, thấy trong transcript G1 ngày 2026-11-04. `stripShellPrefix` của codex-acp chỉ bỏ bash/zsh/sh.
- Hôm nay `explain` so `allowCommands` với cả dòng, nên lệnh Codex xin vượt sandbox không bao giờ được tự cho phép, kể cả `npm test` trần.
- Trước khi so allowlist, bóc **một** lớp shell bọc ngoài. Dùng lại `unwrapSubshell` (`policy/command-match.ts`), cùng đoạn mà deny-list đã dùng qua `extractLeafCommands`.
- Chỉ bóc khi dòng lệnh là **đúng** một lời gọi shell. Không có gì đứng trước hay sau lời gọi đó, bỏ dấu nháy bao ngoài lệnh bên trong.
- Các lớp được bóc:
  - `sh|bash|zsh|dash -c|-lc '…'`;
  - `pwsh|powershell -Command|-c '…'`;
  - `cmd /c …`.
- Không bóc `env`, `sudo`, `-EncodedCommand`, `-File`.
- Giữa tên shell và cờ lệnh chỉ chấp nhận các cờ vô hại: `-NoProfile`, `-NoLogo`, `-NonInteractive`, `-l`, `--login` (*quyết định của mình:* danh sách đóng). Cờ khác thì không bóc, nên vẫn phải hỏi.
- Lệnh bên trong qua đúng quy tắc của lệnh trần: bỏ từ chuyển luồng ở §4, rồi không còn cú pháp shell (`hasShellSyntax`), rồi khớp `allowCommands`. Lệnh bên trong có `;`, pipe, ghi file, `$`, backtick hay ngoặc thì vẫn hỏi.
- Kiểm `denyCommands` và lệnh mạng vẫn chạy trên lệnh gốc qua `extractLeafCommands` như hôm nay. Env nhạy cảm (`hasSensitiveEnv`) vẫn áp.
- Áp cùng quy tắc cho `verify` và `allow_always` như ở trên.

**Test của §4:**
- `npm test 2>&1` → allow. `npm test 2>&1 | tee x` → ask. `npm test > out.txt 2>&1` → ask. `npm test 2>&1 && rm -rf x` → ask (hoặc deny theo `denyCommands`). `echo "2>&1"` (nằm trong nháy) → xử lý như hôm nay. `npm test 2>&1` trong run `read_only` → deny. `npm test 2>&1` với env nhạy cảm → giống `npm test` với env đó.
- Lớp bọc: `"C:\…\pwsh.exe" -Command 'npm test 2>&1'` → allow. `pwsh -NoProfile -Command 'npm test'` → allow. `bash -lc 'npm test'` → allow. `pwsh -Command 'npm test; rm x'` → ask. `pwsh -ExecutionPolicy Bypass -Command 'npm test'` → ask. `pwsh -EncodedCommand …` → ask. `pwsh -Command 'git push x'` → deny (deny-list, như hôm nay).

## 5. Không chạy lại model mặc định vừa lỗi (handover-g1 §4.3)

**Người dùng chốt (hướng (a) của handover):** khi model vừa lỗi là lựa chọn cuối còn lại, kể cả khi đó là model mặc định của agent, thì coi như **hết model để đổi**. Mỗi nơi đi theo đường lỗi "không chuyển" mà nó **đang có hôm nay** khi `switchAvailable` là false. Spec này không thêm cơ chế chờ mới:
- `implement-flow`: `model_failed`/`rate_limited` → chờ giãn cách, thử lại, rồi dừng (`waitThenGiveUp`). Model ghim từ task → dừng (`model_unavailable`).
- `planner.ts` (`runPlanner`) và `integrator.ts` (`runFix`): gọi `nextStep` với `NO_RETRIES` và chỉ xử lý `switch_model`. Bước khác kết thúc lần thử ngay, không chờ. Giữ nguyên như vậy.
- Reviewer: agent đó hết lượt, reviewer kế tiếp nhận.

**Quy tắc chung (khớp với reviewer sau MS.R9):** "đích chuyển" là kết quả của `select` với danh sách loại trừ đã cộng model vừa lỗi. Khi so với danh sách model đã lỗi của luồng, `null` được đổi thành `agent.model` (đổi ở **cả hai phía**, như R9). Một lần chuyển chỉ được tính (`switchAvailable`, `consumeSwitch`) khi đích chuyển chưa lỗi trong luồng này.

- Áp cho cả ba nơi đang dùng cùng khuôn: `implement-flow.ts` (implement, fix, sửa xung đột), `planner.ts` (plan), `integrator.ts` (`runFix`, integrate_fix).
- Reviewer (`review-engine.ts` + `Scheduler.pickReviewer`) **cũng phải sửa** để theo đúng quy tắc. Người dùng muốn reviewer xử lý cùng cách. Hai chỗ lệch hôm nay:
  - `failed()` gọi `consumeSwitch` **trước** khi `pickReviewer` biết còn đích chuyển hay không. Khi không còn, một lần chuyển vẫn bị trừ. Phải chỉ trừ khi có đích.
  - `failed()` không bao giờ chuyển sau một run có model `null` (điều kiện `reviewer.model !== null`). Phải theo quy tắc `null` → `agent.model` như ba nơi kia.
- Run đầu tiên của luồng (chưa có model nào lỗi) không đổi hành vi. Nếu model mặc định đang cooldown vì lỗi ở task khác mà không còn model nào khác, run vẫn chạy model mặc định như hôm nay (*quyết định của mình:* cooldown là gợi ý giữa các task, không phải "đã lỗi trong luồng này"; reviewer sau R9 cũng xử lý vậy).
- Run chạy với model `null` (dùng mặc định của agent) mà lỗi: model đã lỗi là model mà agent báo cho run (`runs.model`, lấy từ `session.model`). Nếu agent không báo, dùng `agent.model`. Từ đó vẫn có thể chuyển sang model khác nếu còn.
- Đích chuyển là `null`: so model thật mà `null` sẽ chạy (`agent.model`) với các model đã lỗi. *Quyết định của mình:* với agent không cấu hình `model` thì không biết `null` sẽ chạy model nào, nên **không** coi `null` là đích chuyển. Như vậy tránh chạy lại đúng model vừa lỗi (ví dụ agent có `modelTiers` mà không có `model`, model A lỗi, `select` trả `null`).
- *Để builder chọn:* cách cài (ví dụ một hàm của `ModelSelector` trả đích chuyển kế tiếp, hoặc `select` trả một trạng thái riêng khi chỉ còn mặc định đã lỗi), miễn ba nơi dùng chung một chỗ và không chép lại logic.
- Test cần có, cho mỗi nơi: agent có `model: X`, chỉ có X (hoặc mọi model khác đã lỗi). Run trên X lỗi `model_failed` → không có run thứ hai được tính là chuyển model (`fallbackFrom`), số lần chuyển còn lại không giảm, và luồng đi đúng nhánh "không chuyển" của nơi đó (xem đầu mục này). Thêm một test: còn model Y chưa thử → vẫn chuyển sang Y như hôm nay.

## 6. Ràng buộc chung

- `docs/conventions.md`: TDD, mỗi task một commit trên `main` (tiền tố do plan đặt), trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, không push.
- Mốc trước khi làm: `pnpm typecheck && pnpm lint && pnpm test` xanh, 87 file, 1313 pass, 3 skipped (HEAD `f235794`). Xong khi cả ba lệnh xanh và số test pass tăng.
- Ghi `decisions.md`: giới hạn sandbox của Codex (§3.2), ánh xạ mode và trust, `2>&1`/`>&2` (§4), bóc lớp shell (§4.1), quy tắc đích chuyển (§5).
- Cập nhật `docs/handover-g1.md` §8 (dòng B), và `docs/handover-ms.md` §2.2.1/§2.2.4 ghi là đã sửa, kèm commit.
- Không đọc, copy hay lưu credential của agent.

## 7. Để builder quyết

- Tên trường cấu hình ánh xạ mode, tên lý do lỗi và cấu trúc code bên trong.
- Chia task và thứ tự trong plan. Ba phần §3, §4 (gồm §4.1), §5 độc lập với nhau.
- Có kiểm thêm một e2e mock cho cả vòng (Codex mock ở `workspace-write` xin quyền → dòng `permission_requests`) hay chỉ test ở mức core. *Gợi ý:* có một e2e, vì đây đúng là bằng chứng G1 lần trước thiếu.
