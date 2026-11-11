# Sửa các phát hiện review của MS.R1–MS.R8: kế hoạch thực hiện

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Mục tiêu:** sửa các phát hiện đã xác nhận trong lượt review `11fbd75..9ee896d` ngày 2026-11-10. Sau khi sửa:
- Reviewer lỗi không bị chạy lại với đúng model vừa lỗi.
- `plannerAgent` giúp chọn agent cho pin `plan` không ghi agent.
- Bảng dự báo model lúc duyệt plan khớp với model sẽ thực sự chạy.
- CLI và MCP dùng chung một cách hiển thị, và báo khi dự báo lỗi.

**Kiến trúc:**
- R9 chỉ sửa phép so cặp đã thử trong `Scheduler.pickReviewer`. `ModelSelector` giữ nguyên, vì `implement-flow` đang dựa vào việc bước 5 trả `null`.
- R10 thêm tham số `plannerAgent` cho `resolvePins`.
- R11 viết lại `forecastPlan`: chọn agent theo đúng luật của `Scheduler.choose`, rồi gọi `ModelSelector.select` qua context. RPC truyền `engine.selector` vào.
- R12 gom định dạng ô dự báo vào một hàm dùng chung và cập nhật handover.

**Tech stack:** TypeScript (ESM, Node 24), pnpm workspace, vitest.

**Spec:** `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md`. Các ký hiệu §n bên dưới trỏ vào spec này: §4 (thứ tự quyết định model, dòng 102–125), §6.3–§6.4 (lỗi, cooldown, review theo cặp), §7 (bảng plan, dòng 240–255).
Đọc thêm: plan trước `docs/superpowers/plans/2026-11-09-model-selection-review-fixes.md` (phần "Quyết định đã chốt") và `docs/conventions.md`.

## Global Constraints

Giữ nguyên Global Constraints của plan gốc `2026-11-05-model-selection-9router.md` và plan `2026-11-09`. Nhắc lại:
- Xong nghĩa là `pnpm typecheck && pnpm lint && pnpm test` đều pass. `pnpm test` mất khoảng 3–4 phút. Mốc hiện tại: 87 file, 1287 pass, 3 skipped.
- TDD: viết test đỏ trước, chạy để thấy đỏ.
- Test chạy được trên Windows. Không test nào gọi agent thật hay mạng.
- Không sửa `packages/web-ui`, `packages/vscode`, hay repo `9router-acp`.
- Commit theo task, tiền tố `MS.R<n>: `, cuối message có `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Làm thẳng trên `main`, không push.
- `modelSource` chỉ gồm `task | plan | config | auto | default`. Hạng chỉ gồm `quality | balanced | fast`.
- Pin `modelSource: 'task'` không bao giờ tự đổi model hay đổi agent (§4, §6.3).

## Quyết định đã chốt cho plan này

Đừng tự chọn khác.

1. **Model `null` của reviewer** nghĩa là "để agent tự dùng model mặc định". Khi so với các cặp đã thử, `pickReviewer` coi `null` là `cfg.model` của agent (nếu có), **ở cả hai phía**: `norm = (m) => m ?? cfg.model ?? null`, bỏ qua cặp khi `e.agentId === agentId && norm(e.model) === norm(sel.model)`.
   - Cặp `(agent, cfg.model)` đã thử → bỏ agent đó ra.
   - `cfg.model` chỉ đang cooldown, chưa thử → vẫn chọn với `model: null`, giữ hành vi hiện có.
   - Cặp đã thử `{ agentId, model: null }` (chạy lúc `cfg.model` đang cooldown) cũng chặn lần chọn sau, dù lần đó ra `null` hay ra đúng `cfg.model`. *(Sửa 2026-11-11: bản cũ chỉ chuẩn hoá phía lựa chọn. Khi `cfg.model` có giá trị, `null !== cfg.model` nên phép so mất nhánh `e.model === null && sel.model === null` cũ: reviewer chạy `null` lỗi `timed_out` sẽ bị chọn lại tới hết `MAX_REVIEWERS`.)*
2. **`plannerAgent` và pin `plan`:**
   - Pin `plan` không ghi agent (kể cả pin đến từ `all`) mà `task.create` có `plannerAgent` → agent của pin là `plannerAgent`. Không gọi `soleOffer`.
   - Sau đó kiểm như một pin có ghi agent: agent phải tồn tại, có vai trò `planner`, và có model đó nếu agent đã báo danh sách model.
   - `plannerAgent` không ảnh hưởng tới các loại việc khác. `all` vẫn có thể lỗi "nhiều agent cùng có model" ở `implement`.
   - Lỗi "differs from plannerAgent" hiện có chỉ còn xảy ra với pin `plan` ghi agent rõ ràng.
3. **Agent dự báo của một subtask** đi theo `Scheduler.choose` (`scheduler.ts:355`) nhưng bỏ phần health và chỗ trống:
   1. `pins.implement.agent`.
   2. Nếu không có pin: `preferredAgent`, khi agent đó tồn tại và có vai trò `implementer`.
   3. Nếu không có `preferredAgent`, có `preferredModel`: implementer đầu tiên (theo thứ tự `implementers`) có `preferredModel` là khoá của `modelTiers`.
   4. Nếu không: implementer duy nhất, khi chỉ có một.
   5. Nếu không: không xác định agent.
4. **Model dự báo** lấy từ `select({ kind: 'implement', agentId, agent, available: models(agentId), pins, subtask: { complexity, preferredModel, reviewRound: 0 } })`. Như vậy dự báo xét cả việc model có trong danh sách agent báo về hay không, cooldown hiện tại, và `autoModelsEnabled`.
   - `source: 'auto'` → không trả `model` (§7: model cụ thể của mức 4 chỉ quyết định lúc chạy), `tier = targetTier('implement', complexity, false)`.
   - `model` khác `null` → `tier = tierOf(agent, model) ?? null`.
   - `model: null` → `modelSource: 'default'`, `tier: null`, không có `model`.
   - Không xác định được agent → chỉ có `complexity` và `tier`. `tier = targetTier(...)` nếu có implementer nào bật `autoModelsEnabled`, nếu không thì `null`.
5. **Ô hiển thị** (dùng chung cho CLI và MCP):
   - `complexity = fc?.complexity ?? s.complexity ?? 'medium'`
   - `tier = fc?.tier ?? '—'`
   - `model`:
     - có `fc.model` → `<model> (<modelSource ?? 'default'>)`
     - `modelSource === 'auto'` → `auto (<tier ?? '—'>)`
     - `modelSource === 'default'` → `default`
     - còn lại → `—`
6. **Dự báo lỗi** không chặn việc duyệt plan, nhưng phải nói ra:
   - CLI ghi stderr `orchestra run: plan forecast unavailable: <message>`.
   - MCP thêm dòng cuối `Model forecast unavailable: <message>` vào text của `orchestra_get_plan`.

## Ngoài phạm vi (ghi vào handover ở Task 4, không sửa)

- `engine.ts:205` gọi `registry.ensureHealth()` cho mọi agent và giữ health cũ của agent đã probe. Chấp nhận, vì health cũ bị xoá khi config đổi. Chỉ ghi lại.
- `integrator.ts:328`: agent `integrate_fix` có health `unknown` → `verify_failed` ngay. Nhánh không ghim cũng vậy, nên đây là lỗi có từ trước MS.R4.
- `implement-flow`: khi model mặc định lỗi và hết model khác, selector trả `null` và agent có thể chạy lại đúng model mặc định của nó. Đã ghi ở phần phát hiện phụ trong handover §5. Ngày 2026-11-11 người dùng quyết định sửa trong giai đoạn B (handover §5, lộ trình), không sửa trong plan này.

## Review Focus

1. **Reviewer không có `modelTiers`, có `model`, chạy lỗi.** Lượt sau phải sang reviewer khác. Nếu không còn ai thì `blocked` với lý do `NO_REVIEWER_REASON`, không chạy lại chính nó. Test ở Task 1.
2. **Model mặc định của reviewer đang cooldown nhưng chưa thử.** Vẫn phải chọn reviewer đó với `model: null`, không được bỏ nhầm. Test ở Task 1.
3. **`all=<model>` cùng `plannerAgent`, khi nhiều agent có model đó.** Pin `plan` phải thuộc `plannerAgent`. Phần `implement` vẫn báo lỗi rõ ràng. Test ở Task 2.
4. **Agent có `modelTiers: {}` và `preferredModel` có trong danh sách.** Dự báo phải hiện `preferredModel (plan)` như lúc chạy thật. Test ở Task 3.
5. **Dự báo lỗi qua RPC.** CLI vẫn hỏi duyệt plan, có dòng stderr. MCP vẫn trả plan, có dòng báo lỗi. Test ở Task 4.

---

### Task 1 (MS.R9): reviewer không chạy lại cặp mặc định đã thử

**Files:**
- Modify: `packages/core/src/orchestrator/scheduler.ts:200-208` (phép so `pairs.some(...)` trong `pickReviewer`)
- Test: `packages/core/src/orchestrator/scheduler.test.ts` (trong `describe('pickReviewer')`), `packages/core/src/orchestrator/review-engine.test.ts`

**Interfaces:**
- Consumes: không đổi. `pickReviewer(subtask, implementer, { exclude?, agentId? }): ReviewerChoice | undefined`.
- Produces: không đổi chữ ký. Hành vi theo Quyết định 1.

- [ ] **Step 1: Viết test đỏ trong `scheduler.test.ts`**
  - `it('a reviewer whose configured model failed is not picked again with the default')`:
    - Reviewer `codex` có roles `['reviewer']`, `model: 'gpt-5'`, không có `modelTiers`. Reviewer `claude` có roles `['reviewer']`. `config({}, { reviewers: ['codex', 'claude'] })`.
    - `pickReviewer(sub, { agentId: 'impl', model: null }, { exclude: [{ agentId: 'codex', model: 'gpt-5' }] })` → `toMatchObject({ agentId: 'claude' })`.
    - Khi chỉ có `codex` trong `reviewers`, cùng lời gọi → `toBeUndefined()`.
  - `it('a reviewer whose default model only cools down still runs with model null')`:
    - Truyền vào `SchedulerOptions.selector` một `ModelSelector` đã gọi `coolDown('codex', 'gpt-5')`. Không có `exclude`.
    - Kết quả `toEqual({ agentId: 'codex', model: null, source: 'default' })`.
  - `it('a reviewer that already ran with model null while its default cooled down is not picked again')`:
    - Cùng selector đang cooldown `('codex', 'gpt-5')`, `reviewers: ['codex', 'claude']`.
    - `pickReviewer(sub, impl, { exclude: [{ agentId: 'codex', model: null }] })` → `toMatchObject({ agentId: 'claude' })`.
    - Test này pass sẵn trên code hiện tại; nó chặn hồi quy của Step 3.

- [ ] **Step 2: Chạy để thấy đỏ**

  Run: `pnpm vitest run packages/core/src/orchestrator/scheduler.test.ts -t "pickReviewer"`
  Expected: test thứ nhất FAIL, vì nhận `agentId: 'codex'`. Test thứ hai và thứ ba có thể đã pass sẵn; chúng giữ hành vi.

- [ ] **Step 3: Sửa phép so trong `pickReviewer`**

  Theo Quyết định 1: `const norm = (m: string | null) => m ?? cfg.model ?? null;` rồi bỏ qua khi `pairs.some((e) => e.agentId === agentId && norm(e.model) === norm(sel.model))`. Phải chuẩn hoá cả `e.model`, nếu không test thứ ba ở Step 1 đỏ. Sửa luôn docstring của `pickReviewer` (`scheduler.ts:110-116`) thêm một câu: "a `null` model counts as the agent's configured `model` when compared with tried pairs".

- [ ] **Step 4: Viết test cho review-engine**

  Trong `review-engine.test.ts`: `it('a failed non-tiered reviewer hands over to the next reviewer instead of running again')`.
  - Dùng hai reviewer như Step 1. Run review đầu tiên (codex, `gpt-5`) thất bại theo kiểu `failed`, không phải `switch_model`. Theo các helper sẵn có trong file.
  - Assert: các run `kind: 'review'` theo thứ tự có `agentId` `['codex', 'claude']`, và `codex` chỉ xuất hiện một lần.

- [ ] **Step 5: Chạy test của hai file, thấy pass**

  Run: `pnpm vitest run packages/core/src/orchestrator/scheduler.test.ts packages/core/src/orchestrator/review-engine.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit**

  `git commit -m "MS.R9: pickReviewer treats a null model as the configured default when matching tried pairs"`

---

### Task 2 (MS.R10): `plannerAgent` chọn agent cho pin `plan`

**Files:**
- Modify: `packages/core/src/orchestrator/model-pins.ts` (`resolvePins`, `resolveAgentPin`)
- Modify: `packages/core/src/orchestrator/task-service.ts:117` (truyền `plannerAgent`)
- Test: `packages/core/src/orchestrator/model-pins.test.ts`, `packages/core/src/orchestrator/task-service.test.ts`

**Interfaces:**
- Produces: `resolvePins(raw: RawPins, ctx: PinContext, options?: { plannerAgent?: string }): ModelPins`. Mặc định `{}`, nên các lời gọi cũ không đổi.

- [ ] **Step 1: Viết test đỏ trong `model-pins.test.ts`**

  Dùng helper `context(...)` có sẵn. Thêm tham số `options` vào `failure(raw, ctx, options?)`.
  - `it('a plan pin without an agent takes plannerAgent even when several planners offer the model')`
    - Context `{ claude: { models: ['sonnet'] }, router: { models: ['sonnet'] } }`.
    - `resolvePins({ plan: { model: 'sonnet' } }, ctx, { plannerAgent: 'claude' })` → `toEqual({ plan: { agent: 'claude', model: 'sonnet' } })`.
  - `it('plannerAgent does not help other kinds of an all pin')`
    - Cùng context, `{ all: { model: 'sonnet' } }`, `plannerAgent: 'claude'`.
    - Message của lỗi chứa `model "sonnet" is offered by claude, router`, do `implement` gây ra.
  - `it('a plannerAgent that does not offer the plan model is rejected')`
    - Context `{ claude: { models: ['opus'] }, router: { models: ['sonnet'] } }`, pin `{ plan: { model: 'sonnet' } }`, `plannerAgent: 'claude'`.
    - Message là `model "sonnet" is not offered by claude`.
  - `it('a plannerAgent without the planner role is rejected')`
    - Context `{ worker: { roles: ['implementer'], models: ['sonnet'] } }`, `plannerAgent: 'worker'`.
    - Message là `agent "worker" lacks the planner role for plan`.

- [ ] **Step 2: Viết test đỏ trong `task-service.test.ts`**

  Đặt cạnh test `'accepts a plan pin equal to plannerAgent'` (dòng ~279):
  - `it('a model-only plan pin resolves to plannerAgent')`
  - `createTask(input({ plannerAgent: 'router', models: { plan: { model: 'ds/a' } } }))` → `task.models?.plan` là `{ agent: 'router', model: 'ds/a' }`.
  - Context của test phải có thêm một planner khác cũng có `ds/a`, để chứng minh không còn lỗi "nhiều agent cùng có model".

- [ ] **Step 3: Chạy để thấy đỏ**

  Run: `pnpm vitest run packages/core/src/orchestrator/model-pins.test.ts packages/core/src/orchestrator/task-service.test.ts`
  Expected: test mới FAIL. Hiện tại `resolvePins` bỏ qua tham số thứ ba và báo lỗi "offered by".

- [ ] **Step 4: Sửa code**

  Sửa theo Quyết định 2:
  - Trong `resolveAgentPin`, với `kind === 'plan'`, agent là `pin.agent ?? options.plannerAgent ?? soleOffer(...)`.
  - Phép kiểm danh sách model (`model-pins.ts:102`) áp mỗi khi agent không đến từ `soleOffer`.
  - Trong `task-service.ts`, `resolveModels` nhận thêm `plannerAgent` và truyền vào `resolvePins`.

- [ ] **Step 5: Chạy lại, thấy pass**

  Cùng lệnh ở Step 3. Expected: PASS, cả test cũ `'rejects a plan pin whose agent differs from plannerAgent'`.

- [ ] **Step 6: Commit**

  `git commit -m "MS.R10: plannerAgent picks the agent of a plan pin written without one"`

---

### Task 3 (MS.R11): dự báo model dùng chung luật với lúc chạy

**Files:**
- Modify: `packages/core/src/orchestrator/plan-forecast.ts` (viết lại `forecastPlan`)
- Modify: `packages/core/src/rpc/server.ts:482-496` (case `plan.forecast`)
- Test: `packages/core/src/orchestrator/plan-forecast.test.ts`, `packages/core/src/rpc/server.test.ts`

**Interfaces:**
- Consumes: `ModelSelector.select(input: SelectInput): Selection` và `targetTier` từ `model-selector.ts`. `tierOf`, `autoModelsEnabled` từ `agents/model-catalog.ts`.
- Produces:

  ```ts
  export type ForecastContext = {
    pins?: ModelPins;
    agents: (id: string) => AgentConfig | undefined;
    /** roles.implementers order (or every agent), already filtered to the implementer role. */
    implementers: readonly string[];
    /** The agent's reported model list; undefined when it reported none. */
    models: (id: string) => readonly string[] | undefined;
    select: (input: SelectInput) => Selection;
  };
  export function forecastPlan(plan: PlanV1, ctx: ForecastContext): PlanForecast[];
  ```

  Kiểu `PlanForecast` trong `@orchestra/protocol` giữ nguyên.

- [ ] **Step 1: Đổi helper test sang context mới**

  Thêm `ctxOf(agents: AgentConfig[], over?: Partial<ForecastContext> & { selector?: ModelSelector })`. Hàm này dựng:
  - `agents` từ map;
  - `implementers` là các id có vai trò `implementer`;
  - `models` mặc định trả `undefined`;
  - `select` gọi `selector ?? new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 })`.

  Sửa 6 test hiện có sang `ctxOf`. Kết quả mong đợi của chúng không đổi, trừ test pin ở dòng ~31: `tier` giờ là `tierOf` của model ghim, cập nhật giá trị cho khớp.

- [ ] **Step 2: Viết test đỏ mới**
  - `it('modelTiers {} counts as auto, like the selector')`
    - Agent `9router` có `modelTiers: {}`, `models` trả `['cc/claude-sonnet-4']`. Subtask có `complexity: 'low'`.
    - → `{ modelSource: 'auto', tier: 'fast' }`, không có `model`.
    - Thêm `preferredModel: 'cc/claude-sonnet-4'` → `{ model: 'cc/claude-sonnet-4', modelSource: 'plan', tier: 'balanced' }`.
  - `it('a preferredModel the agent does not report falls to the next level')`
    - Agent có `modelTiers: { a: { tier: 'fast' } }` và `modelByKind: { implement: 'a' }`. `models` trả `['a']`. `preferredModel: 'x'`.
    - → `{ model: 'a', modelSource: 'config' }`.
  - `it('a cooling modelByKind model is not forecast')`
    - Agent như test trên, không có `preferredModel`. Selector đã gọi `coolDown(id, 'a')`.
    - Agent không có `model`, nên bước 5 trả `null` → `toEqual({ key, complexity: 'medium', tier: null, modelSource: 'default' })`.
  - `it('tier follows the pinned model, not the complexity')`
    - Agent `9router` có `modelTiers: {}`, để `tierOf` dùng bảng hạng mặc định (`*opus*` → `quality`). Pin `implement: { agent: '9router', model: 'cx/claude-opus' }`. Subtask có `complexity: 'low'`.
    - → `{ model: 'cx/claude-opus', modelSource: 'task', tier: 'quality' }`.
  - `it('a preferredAgent without the implementer role is ignored')`
    - Agent `rev` có roles `['reviewer']` và `model: 'r-model'`. Agent `claude` là implementer, có `model: 'c-model'`. `preferredAgent: 'rev'`.
    - → `{ model: 'c-model', modelSource: 'default' }`.
  - `it('preferredModel goes to the implementer whose modelTiers declare it')`
    - Implementers `claude` (không có `modelTiers`) và `9router` (`modelTiers: { 'ds/x': { tier: 'fast' } }`). `preferredModel: 'ds/x'`, không có `preferredAgent`.
    - → `{ model: 'ds/x', modelSource: 'plan', tier: 'fast' }`.
  - `it('several implementers and no hint give only complexity and tier')`
    - Hai implementer, một agent có `modelTiers`. Subtask không có gợi ý nào, `complexity: 'high'`.
    - → `toEqual({ key, complexity: 'high', tier: 'quality' })`.

- [ ] **Step 3: Chạy để thấy đỏ**

  Run: `pnpm vitest run packages/core/src/orchestrator/plan-forecast.test.ts`
  Expected: FAIL, vì kiểu context mới chưa tồn tại hoặc kết quả sai.

- [ ] **Step 4: Viết lại `forecastPlan`**

  Theo Quyết định 3 và 4. Tách hàm nội bộ `forecastAgent(s, ctx): string | undefined` cho phần chọn agent. Không còn đoạn tự chép thứ tự ưu tiên của selector.

- [ ] **Step 5: Nối RPC**

  Trong `rpc/server.ts`, case `plan.forecast` truyền thêm:
  - `models: (id) => registry?.models(id)`
  - `select: (input) => selector.select(input)`, với `selector = engine?.selector ?? fallbackSelector`.

  `fallbackSelector` là một `new ModelSelector({ clock: systemClock, cooldownMs: () => 600_000 })`, tạo một lần trong `createRpcServer`.

  Thêm vào `server.test.ts`: `it('plan.forecast uses the engine selector cooldowns')` nếu file đã có engine thật trong test. Nếu không, giữ test `'plan.forecast returns the pinned model for each subtask'` pass là đủ.

- [ ] **Step 6: Chạy test, thấy pass**

  Run: `pnpm vitest run packages/core/src/orchestrator/plan-forecast.test.ts packages/core/src/rpc/server.test.ts`
  Expected: PASS.

- [ ] **Step 7: Commit**

  `git commit -m "MS.R11: plan forecast picks the agent like the scheduler and the model through ModelSelector"`

---

### Task 4 (MS.R12): ô dự báo dùng chung, báo lỗi dự báo, cập nhật handover

**Files:**
- Modify: `packages/core/src/orchestrator/plan-forecast.ts` (thêm `forecastCells`)
- Modify: `packages/core/src/cli/render.ts:137-167`, `packages/core/src/cli/run.ts:198-203`
- Modify: `packages/core/src/mcp/formatters.ts:42-77`, `packages/core/src/mcp/server.ts:185-195`
- Modify: `docs/handover-ms.md` §1 và §5
- Test: `packages/core/src/cli/render.test.ts`, `packages/core/src/cli/run-review-flow.test.ts`, `packages/core/src/mcp/server.test.ts`
  - *(Sửa 2026-11-11: không dùng `run.test.ts`. File đó spawn CLI thật với core và mock-agent, không chèn được `plan.forecast` lỗi. `run-review-flow.test.ts` gọi thẳng `approvePlanFlow` với client giả, xem test ở dòng ~269.)*

**Interfaces:**
- Consumes: `PlanForecast` (protocol).
- Produces:
  - `forecastCells(s: Pick<PlanV1['subtasks'][number], 'key' | 'complexity'>, forecast: readonly PlanForecast[] | undefined): { complexity: string; tier: string; model: string }` trong `plan-forecast.ts`.
  - `formatPlanSummary(version, plan, forecast?, forecastError?: string): string`.

- [ ] **Step 1: Viết test đỏ**
  - `plan-forecast.test.ts`: `describe('forecastCells')` với 4 trường hợp của Quyết định 5:
    - `{ model: 'a', modelSource: 'config' }` → `model: 'a (config)'`
    - `{ modelSource: 'auto', tier: 'fast' }` → `'auto (fast)'`
    - `{ modelSource: 'default', tier: null }` → `'default'`, `tier: '—'`
    - không có forecast → `complexity` lấy từ subtask (mặc định `'medium'`), `tier: '—'`, `model: '—'`
  - `run-review-flow.test.ts`: `it('prints a plan forecast error to stderr and still asks for approval')`. Gọi `approvePlanFlow(client, taskId, io, false, 'step')` với `io.stdin.isTTY = true`, client giả trả một plan `proposed` cho `task.get` và làm `plan.forecast` ném `new Error('boom')`; stdin trả `n` để kết thúc vòng lặp.
    - stderr chứa `orchestra run: plan forecast unavailable: boom`.
    - stdout vẫn có dòng `approve plan?`.
  - `mcp/server.test.ts`: `it('get_plan reports a forecast error')`. Mock `plan.forecast` ném `boom` (cạnh mock ở dòng ~361).
    - Text kết thúc bằng dòng `Model forecast unavailable: boom`.
    - `structuredContent` không có `forecast`.

- [ ] **Step 2: Chạy để thấy đỏ**

  Run: `pnpm vitest run packages/core/src/orchestrator/plan-forecast.test.ts packages/core/src/cli/run-review-flow.test.ts packages/core/src/mcp/server.test.ts`
  Expected: các test mới FAIL.

- [ ] **Step 3: Sửa code**
  - Viết `forecastCells` theo Quyết định 5.
  - `renderPlanTable` và `formatPlanSummary` chỉ gọi `forecastCells`, bỏ phần tự tính.
  - Hai khối `catch {}` lấy `err` và báo theo Quyết định 6.

- [ ] **Step 4: Chạy lại test, thấy pass, rồi cập nhật các test render/MCP cũ nếu còn đỏ**

  Chỉ được đổi giá trị mong đợi khi lý do là ô `default` mới. Run: cùng lệnh ở Step 2, cộng `packages/core/src/cli/render.test.ts`. Expected: PASS.

- [ ] **Step 5: Cập nhật `docs/handover-ms.md`**
  - §1: HEAD mới.
  - Bảng §5: thêm dòng `MS.R8` (`9ee896d`) và `MS.R9–R12` cùng các commit.
  - Thêm mục `### Review lại 11fbd75..9ee896d (2026-11-10)`. Liệt kê các phát hiện đã sửa, mỗi dòng ghi task. Chép nguyên phần "Ngoài phạm vi" của plan này làm việc còn mở.
  - Bỏ dòng "Docstring của `pickReviewer` đã cũ", vì Task 1 đã sửa.

- [ ] **Step 6: Kiểm chứng toàn bộ**

  Run: `pnpm typecheck && pnpm lint && pnpm test`
  Expected: exit 0. Số test pass lớn hơn 1287 và không có file đỏ. Ghi số liệu thật vào handover §5.

- [ ] **Step 7: Commit**

  `git commit -m "MS.R12: one forecast cell format for CLI and MCP, report forecast errors, record review fixes"`
