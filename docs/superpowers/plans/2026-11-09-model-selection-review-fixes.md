# Sửa các phát hiện review của MS.9–MS.11: kế hoạch thực hiện

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Mục tiêu:** sửa 10 phát hiện của lượt review lại `d74cafb..11fbd75`, liệt kê ở `docs/handover-ms.md` §5. Sau khi sửa, pin `agent:model` thực sự quyết định agent; dữ liệu model hiển thị trên CLI/MCP đúng như spec §7; việc loại reviewer đã thử theo đúng cặp `(agent, model)`.

**Kiến trúc:**
- Phần agent của pin được áp ở đúng nơi đang chọn agent: `Scheduler.choose`, `Scheduler.pickReviewer`, `Scheduler.pickImplementer`, và `Planner`. `ModelSelector` giữ nguyên.
- Dự báo model của plan được tính phía core bằng một hàm thuần, trả qua RPC mới `plan.forecast`. CLI và MCP chỉ hiển thị kết quả này.
- Các sửa còn lại nằm gọn trong từng file.

**Tech stack:** TypeScript (ESM, Node 24), pnpm workspace, vitest, zod 4.6.7, `@modelcontextprotocol/sdk`.

**Tài liệu phải đọc trước:**
- Spec: `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md`, nhất là §4 (dòng 102–125), §6, §7. Các ký hiệu §n bên dưới trỏ vào spec này.
- Plan gốc: `docs/superpowers/plans/2026-11-05-model-selection-9router.md`, gồm Global Constraints và Task 9–11.
- `docs/conventions.md`.

## Global Constraints

Giữ nguyên toàn bộ Global Constraints của plan gốc. Nhắc lại các điểm hay vi phạm:
- Xong nghĩa là `pnpm typecheck && pnpm test && pnpm lint` đều pass. Toàn bộ `pnpm test` mất khoảng 3–4 phút.
- TDD: viết test đỏ trước.
- Test chạy được trên Windows.
- Không test nào gọi agent thật hay mạng.
- Không sửa `packages/web-ui`, `packages/vscode`, hay repo `9router-acp`.
- Không đọc config hoặc key của 9router-acp.
- Commit theo task, tiền tố `MS.R<n>: `.
  - Cuối message có `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Không push, làm thẳng trên `main`.
- `modelSource` chỉ gồm `task | plan | config | auto | default`. Hạng chỉ gồm `quality | balanced | fast`.
- Pin do người dùng ghim (`modelSource: 'task'`) **không bao giờ** tự đổi model hay đổi agent khi lỗi (§4, §6.3).

## Quyết định đã chốt cho plan này

Đây là những chỗ spec chưa nói rõ. Đừng tự chọn khác.

1. **Agent ghim là ứng viên duy nhất** cho loại việc đó. Nó bỏ qua `roles.implementers`/`roles.reviewers`, `preferredAgent` và `preferredModel`.
   - Agent ghim khoẻ và còn chỗ → chạy.
   - Đang bận, hoặc health `unknown` → chờ.
   - `unhealthy`, hoặc đã nằm trong `excludedAgents` của subtask → `blocked`, với lý do hiện có (`NO_AGENT_REASON` cho implement, `NO_REVIEWER_REASON` cho review).
2. **`plan`:** planner = `pins.plan.agent ?? task.plannerAgent ?? roles.planner`.
   - `task.create` có cả `plannerAgent` lẫn `models.plan.agent` mà hai giá trị khác nhau → `InvalidParams`, thông điệp `plan pin agent "<pin>" differs from plannerAgent "<plannerAgent>"`.
3. **`integrate_fix`:** có `pins.integrate_fix.agent` thì chỉ chọn agent đó. Không khoẻ → đi theo nhánh hiện có `verify_failed: no implementer for integrate_fix`.
4. **`fix`:** không đổi. `fix` luôn chạy trên agent đã implement.
5. **Danh sách model của agent khi kiểm pin** (§6, dòng 236–237):
   - Health đã báo danh sách khác rỗng → **chỉ** dùng danh sách đó.
   - Chưa báo → dùng các khoá của `modelTiers`.
   - Không có cả hai → agent không "offer" model nào, khi đoán agent cho pin không ghi agent.
6. **Pin không ghi agent** chỉ xét các agent **có vai trò** của loại việc (`plan→planner`, `review→reviewer`, còn lại `implementer`).
7. **Ngữ nghĩa `exclude` của `pickReviewer`:**
   - Phần tử dạng **chuỗi** `'agentId'` → loại cả agent.
   - Phần tử dạng **cặp** `{ agentId, model }`, kể cả `model: null` → chỉ loại đúng cặp đó.
   - `review-engine` chỉ đẩy cặp vào `exclude`, không đẩy chuỗi, nên một reviewer có `modelTiers` từng chạy model mặc định vẫn được thử model khác trong tier.
8. **Dự báo model của plan:** spec §7 dòng 246. Quy tắc nằm ở Task 5.

## Review Focus

1. **Pin `implement=<agent>:<model>` trong khi plan đặt `preferredAgent` là agent khác.** Phải chạy trên agent ghim với đúng model ghim, `modelSource: 'task'`. Test ở Task 3 và e2e ở Task 4.
2. **Agent ghim bị `unhealthy`, hoặc bị loại sau một lần reassign.** Subtask phải `blocked`, không được âm thầm chuyển sang agent khác. Test ở Task 3.
3. **Hai agent cùng báo một model nhưng chỉ một agent có vai trò `implementer`.** `implement=<model>` không ghi agent phải resolve được về agent đó, không báo mơ hồ. Test ở Task 1.
4. **Gọi `task.create` có pin ngay sau khi daemon khởi động,** khi health chưa được probe. Kết quả phải giống như khi đã probe. Test ở Task 2.
5. **Reviewer có `modelTiers` từng chạy model mặc định (`null`) rồi lỗi.** Lần chọn sau phải thử được model trong tier đã hết cooldown. Test ở Task 7.

---

## File Structure

| File | Trách nhiệm | Task |
|---|---|---|
| `packages/core/src/orchestrator/model-pins.ts` | Kiểm và resolve pin | 1 |
| `packages/core/src/orchestrator/task-service.ts` | `createTask` gọi resolve (async), kiểm `plannerAgent` | 1, 2 |
| `packages/core/src/orchestrator/engine.ts` | Cung cấp `PinContext` sau `ensureHealth` | 2 |
| `packages/core/src/orchestrator/scheduler.ts` | Áp agent ghim cho implement, review, integrate_fix; ngữ nghĩa `exclude` | 3, 7 |
| `packages/core/src/orchestrator/planner.ts` | Áp agent ghim cho plan | 4 |
| `packages/core/src/orchestrator/integrator.ts` | Truyền agent ghim vào `pickImplementer` | 4 |
| `packages/core/src/orchestrator/plan-forecast.ts` (mới) | Hàm thuần dự báo complexity/tier/model cho từng subtask | 5 |
| `packages/protocol/src/rpc.ts` | Kiểu `PlanForecast`, RPC `plan.forecast` | 5 |
| `packages/core/src/rpc/server.ts` | Handler `plan.forecast` | 5 |
| `packages/core/src/cli/render.ts`, `cli/run.ts` | Bảng plan dùng forecast; dòng `run.started` | 5, 6 |
| `packages/core/src/mcp/formatters.ts`, `mcp/server.ts` | Tóm tắt plan dùng forecast; schema `models` | 5, 6 |
| `packages/core/src/orchestrator/run-manager.ts` | `oldModel` trong `run.started` | 6 |
| `packages/mock-agent/src/scenario-select.ts` | Chỉ fallback khi thiếu file | 6 |
| `docs/handover-ms.md`, `docs/usage-9router.md` | Cập nhật trạng thái và tài liệu | 8 |

---

### Task 1: Kiểm pin theo vai trò và theo danh sách model đã biết (phát hiện 4, 5; quyết định 2, 5, 6)

**Files:**
- Modify: `packages/core/src/orchestrator/model-pins.ts` (`offers`, `soleOffer`, `resolveAgentPin`)
- Modify: `packages/core/src/orchestrator/task-service.ts` (`createTask`)
- Test: `packages/core/src/orchestrator/model-pins.test.ts`, `packages/core/src/orchestrator/task-service.test.ts`

**Interfaces:**
- Giữ nguyên chữ ký `resolvePins(raw: RawPins, ctx: PinContext): ModelPins`.
- `soleOffer(kind, model, ctx)` chỉ xét `ctx.ids()` có `ROLE_OF[kind]` trong `roles`.
- `offers(ctx, id, model)`:
  - `knownList(ctx, id)` khác `undefined` → `list.includes(model)`;
  - ngược lại → `Object.hasOwn(modelTiers ?? {}, model)`.

- [ ] **Step 1: Viết test đỏ trong `model-pins.test.ts`**
  - `'resolves a model offered by two agents when only one has the role for the kind'`:
    - Agent `nr` có roles `['planner','implementer']`, agent `nr-rev` có roles `['reviewer']`, cả hai báo `['ds/a']`.
    - `resolvePins({ implement: { model: 'ds/a' } }, ctx)` → `{ implement: { agent: 'nr', model: 'ds/a' } }`.
    - `resolvePins({ review: { model: 'ds/a' } }, ctx)` → `{ review: { agent: 'nr-rev', model: 'ds/a' } }`.
  - `'rejects a modelTiers model the agent no longer reports'`:
    - Agent `nr` báo `['a','b']`, `modelTiers` có `c`.
    - `resolvePins({ implement: { model: 'c' } }, ctx)` ném lỗi `InvalidParams` với message `'unknown model "c"'`.
  - `'still finds a modelTiers model when the agent reports no list'`: test hiện có dòng 61 phải còn pass. Không sửa test đó.
- [ ] **Step 2: Viết test đỏ trong `task-service.test.ts`**
  - `'rejects a plan pin whose agent differs from plannerAgent'`:
    - `createTask(input({ plannerAgent: 'other', models: { plan: { agent: 'router', model: 'ds/a' } } }))` reject với `code: ErrorCodes.InvalidParams`, `message: 'plan pin agent "router" differs from plannerAgent "other"'`.
    - `store.tasks.list()` không thêm task nào.
  - `'accepts a plan pin equal to plannerAgent'`: cùng input nhưng `plannerAgent: 'router'` → tạo task thành công.
- [ ] **Step 3: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/model-pins.test.ts packages/core/src/orchestrator/task-service.test.ts`
  Kỳ vọng: 4 test mới FAIL; các test cũ vẫn pass.
- [ ] **Step 4: Sửa `offers`/`soleOffer` theo Interfaces.** Trong `createTask`, kiểm `plannerAgent` ngay sau `resolveModels`, trước mọi thao tác git.
- [ ] **Step 5: Chạy lại lệnh ở Step 3.** Kỳ vọng: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add packages/core/src/orchestrator/model-pins.ts packages/core/src/orchestrator/model-pins.test.ts packages/core/src/orchestrator/task-service.ts packages/core/src/orchestrator/task-service.test.ts
  git commit -m "MS.R1: pins without an agent match only agents with the kind's role and their reported models; plan pin must match plannerAgent"
  ```

---

### Task 2: Kiểm pin trên health mới nhất (phát hiện 6)

**Files:**
- Modify: `packages/core/src/orchestrator/task-service.ts` (`TaskServiceOptions.modelPins`, `resolveModels`)
- Modify: `packages/core/src/orchestrator/engine.ts:204-209`
- Test: `packages/core/src/orchestrator/task-service.test.ts`, `packages/core/src/orchestrator/engine.test.ts`

**Interfaces:**
- `TaskServiceOptions.modelPins?: () => PinContext | Promise<PinContext>`.
- `private async resolveModels(raw: RawPins | undefined): Promise<ModelPins | undefined>`. Hàm này vẫn được gọi trước `workspace.headCommit()`. Chỉ gọi provider khi `raw` có ít nhất một khoá, để task không có pin không phải chờ probe.
- Engine cung cấp: `modelPins: async () => { await this.registry.ensureHealth(); return { ...như hiện tại } }`. `ensureHealth()` chỉ probe agent có health `unknown`, và dùng chung probe đang chạy.

- [x] **Step 1: Test đỏ trong `task-service.test.ts`**
  - `'awaits an async pin context before validating'`: `makeService` dùng provider `async () => { await Promise.resolve(); return pinContext; }`. `createTask(input({ models: { implement: { model: 'ds/a' } } }))` trả `task.models.implement` là `{ agent: 'router', model: 'ds/a' }`.
  - `'does not ask for the pin context when no pins are given'`: provider là `vi.fn()`. `createTask(input())` xong thì `expect(provider).not.toHaveBeenCalled()`.
- [x] **Step 2: Test đỏ trong `engine.test.ts`**
  - `'task.create with pins probes unknown agent health first'`:
    - Tạo Engine với một agent mock có health `unknown`, model `x` chỉ có trong danh sách health (không có trong `modelTiers`).
    - Gọi `createTask` với `models: { implement: { model: 'x' } }` → thành công, `task.models.implement.agent` là agent đó.
    - Dùng helper dựng Engine sẵn có trong file; nếu helper chưa nhận agent config tùy ý thì thêm tham số.
- [x] **Step 3: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/task-service.test.ts packages/core/src/orchestrator/engine.test.ts`
- [x] **Step 4: Cài đặt theo Interfaces.**
- [x] **Step 5: Chạy lại lệnh ở Step 3.** Kỳ vọng: PASS.
- [x] **Step 6: Commit** `MS.R2: validate task pins against fresh agent health`

---

### Task 3: Scheduler dùng agent ghim cho implement, review, integrate_fix (phát hiện 1, phần Scheduler; quyết định 1, 3)

**Files:**
- Modify: `packages/core/src/orchestrator/scheduler.ts`: `choose` (dòng ~336), `implementerAvailability` (dòng ~239), `pickReviewer` (dòng ~113), `pickImplementer` (dòng ~225)
- Test: `packages/core/src/orchestrator/scheduler.test.ts`

**Interfaces:**
- Dùng sẵn: `SchedulerOptions.taskModels?: (taskId: string) => ModelPins | undefined` (đã có, dòng 70).
- `choose(detail, subtask)` đọc `this.options.taskModels?.(detail.task.id)?.implement?.agent`. Có giá trị → áp quyết định 1, với `Choice` hiện có (`start | wait | block`).
- `implementerAvailability(taskId, subtaskId)` trả kết quả nhất quán với `choose`: agent ghim `unhealthy` hoặc bị exclude → `'block'`.
- `pickReviewer(subtask, implementer, options)`: có `taskPins.review.agent` → `candidates` chỉ gồm agent đó. Agent đó vẫn phải khoẻ, có vai trò `reviewer`, và qua `options.agentId`, `exclude`.
- `pickImplementer(options: { exclude?: readonly string[]; agentId?: string } = {})`: có `agentId` thì chỉ xét agent đó; agent không khoẻ → `undefined`.

- [x] **Step 1: Test đỏ.** Thêm `describe('task pins')` vào `scheduler.test.ts`. Truyền `taskModels` vào `world()`; nếu helper chưa nhận thì thêm tham số `taskModels`.
  - `'starts implement on the pinned agent even when the plan prefers another'`:
    - Pin `{ implement: { agent: 'codex', model: 'm' } }`, plan `spec('S1', [], { preferredAgent: 'claude' })`.
    - `w.started` là `[{ subtaskId: task.sub('S1'), agentId: 'codex' }]`.
  - `'waits while the pinned implementer is busy instead of using another agent'`:
    - `codex` đầy chỗ.
    - `w.started` rỗng, subtask vẫn `ready`.
  - `'blocks when the pinned implementer is unhealthy'`:
    - `codex` unhealthy.
    - Subtask `blocked`, lý do `NO_AGENT_REASON`.
    - `scheduler.implementerAvailability(task.id, sub)` là `'block'`.
  - `'blocks when the pinned implementer was excluded by a reassign'`:
    - `excludedAgents` trả `['codex']`.
    - Subtask `blocked`.
  - `'pickReviewer takes only the pinned review agent'`:
    - Hai reviewer khoẻ `a`, `b`, pin `{ review: { agent: 'b', model: 'x' } }`.
    - `pickReviewer(sub, impl)` → `{ agentId: 'b', model: 'x', source: 'task' }`.
    - `b` unhealthy → `undefined`.
  - `'pickImplementer honours agentId'`:
    - `pickImplementer({ agentId: 'codex' })` → `'codex'`.
    - `codex` unhealthy → `undefined`.
  - Kiểm soát: `'without pins the existing choice is unchanged'`. Các test trong `describe('implementer selection')` phải còn pass, không cần thêm.
- [x] **Step 2: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/scheduler.test.ts`
- [x] **Step 3: Cài đặt theo Interfaces.**
  - Trong `choose`, nhánh pin đặt **trước** nhánh `preferred`.
  - Lấy health bằng `registry.healthState(id)`: `'unknown'` → `wait`; khác `'healthy'` → `block`.
- [x] **Step 4: Chạy lại lệnh ở Step 2,** rồi `npx vitest run packages/core/src/orchestrator`. Kỳ vọng: PASS.
- [x] **Step 5: Commit** `MS.R3: pinned agents replace the scheduler's choice for implement, review and integrate_fix`

---

### Task 4: Planner và Integrator dùng agent ghim; e2e chứng minh (phát hiện 1, phần còn lại; quyết định 2, 3)

**Files:**
- Modify: `packages/core/src/orchestrator/planner.ts:83` và `:150`
- Modify: `packages/core/src/orchestrator/integrator.ts:327`
- Test: `packages/core/src/orchestrator/planner.test.ts`, `packages/core/src/orchestrator/integrator.test.ts`, `e2e/core/models.test.ts`, và fixture mới trong `e2e/fixtures/scenarios/models/`

**Interfaces:**
- Dùng `Scheduler.pickImplementer({ agentId })` từ Task 3.
- Planner: `const agentId = task.models?.plan?.agent ?? task.plannerAgent ?? this.config().roles?.planner;` ở cả `plan()` lẫn `amend()`.
- Integrator: `scheduler.pickImplementer({ agentId: detail.task.models?.integrate_fix?.agent })`. Lấy `detail` từ `taskService.getTask(taskId)` nếu chỗ đó chưa có sẵn.

- [x] **Step 1: Test đỏ**
  - `planner.test.ts`, `'plans on the pinned plan agent instead of roles.planner'`:
    - `roles.planner = 'claude'`, task có `models.plan = { agent: 'codex', model: 'p' }`.
    - Run `plan` được start với `agentId: 'codex'`, `model: 'p'`, `modelSource: 'task'`.
  - `integrator.test.ts`, `'integrate_fix runs on the pinned agent'`:
    - Pin `integrate_fix = { agent: 'codex', model: 'f' }`.
    - Run `integrate_fix` có `agentId: 'codex'`.
  - `e2e/core/models.test.ts`, test mới `'6 a pinned agent overrides the plan preferredAgent'`:
    - Fixture plan đặt `preferredAgent: 'mock-claude'`.
    - Chạy `orchestra run ... --model implement=mock-codex:<model mock-codex báo>`.
    - Run `implement` trong DB có `agent_id = 'mock-codex'` và `model_source = 'task'`.
    - Sao chép cấu trúc của test 1; tạo fixture riêng, không sửa fixture của test 1.
- [x] **Step 2: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/planner.test.ts packages/core/src/orchestrator/integrator.test.ts e2e/core/models.test.ts`
- [x] **Step 3: Cài đặt theo Interfaces.**
- [x] **Step 4: Chạy lại lệnh ở Step 2.** Kỳ vọng: PASS.
- [x] **Step 5: Commit** `MS.R4: planner and integrator use the pinned agent; e2e for a pin that overrides preferredAgent`

---

### Task 5: Dự báo model của plan cho CLI và MCP (phát hiện 7, 8; spec §7 dòng 246)

**Files:**
- Create: `packages/core/src/orchestrator/plan-forecast.ts`, `plan-forecast.test.ts`
- Modify: `packages/protocol/src/rpc.ts`: kiểu `PlanForecast`, method `'plan.forecast'` trong `RpcMethods` và trong `methodNames` (dòng ~237)
- Modify: `packages/core/src/rpc/server.ts`: handler `plan.forecast`
- Modify: `packages/core/src/cli/render.ts`: `renderPlanTable`; bỏ `PlanRenderOptions`
- Modify: `packages/core/src/cli/run.ts:198`
- Modify: `packages/core/src/mcp/formatters.ts`: `formatPlanSummary`
- Modify: `packages/core/src/mcp/server.ts:184`
- Test: `plan-forecast.test.ts`, `cli/render.test.ts`, `rpc/server.test.ts`, `mcp/server.test.ts`

**Interfaces:**
- `packages/protocol/src/rpc.ts`:
  ```ts
  export type PlanForecast = {
    key: string;
    complexity: Complexity;          // thiếu thì 'medium'
    tier: ModelTier | null;          // null = không agent nào có modelTiers áp dụng (hiển thị '—')
    model?: string;                  // chỉ khi biết trước lúc chạy (nguồn task/plan/config/default)
    modelSource?: ModelSource;       // 'auto' khi model chưa biết nhưng có tier
  };
  'plan.forecast': { params: { taskId: string; version: number }; result: PlanForecast[] };
  ```
- `plan-forecast.ts`:
  `forecastPlan(plan: PlanV1, ctx: { pins?: ModelPins; agents: (id: string) => AgentConfig | undefined; implementers: readonly string[] }): PlanForecast[]`
  - `implementers` là các agent có vai trò `implementer`, theo `roles.implementers` nếu được đặt.
  - Quy tắc cho mỗi subtask (kind `implement`). Agent dự kiến: `pins.implement.agent ?? s.preferredAgent ?? (implementers.length === 1 ? implementers[0] : undefined)`.
  - "Có tier":
    - Agent dự kiến có `modelTiers` khác rỗng.
    - Hoặc chưa biết agent và có ít nhất một implementer có `modelTiers`.
  - `tier` = `targetTier('implement', s.complexity, false)` nếu "có tier", ngược lại `null`.
  - Model, theo thứ tự, mức đầu tiên có giá trị thắng:
    1. `pins.implement` → `{ model, modelSource: 'task' }`.
    2. `s.preferredModel` và "có tier" → `'plan'`.
    3. `agent.modelByKind.implement` → `'config'`.
    4. "Có tier" → `{ modelSource: 'auto' }`, không có `model`.
    5. `agent.model` → `'default'`.
    6. Còn lại: không có `model`, không có `modelSource`.
- Handler `plan.forecast`:
  - Lấy plan đúng `version` của task. Không có → `NotFound`, như `plan.approve`.
  - Gọi `forecastPlan` với `pins = task.models`, `agents = registry.config`, `implementers` = theo `configService.get().roles?.implementers`, lọc theo vai trò `implementer`.
  - Không có `registry` → trả forecast với `agents: () => undefined`, `implementers: []`.
- `renderPlanTable(plan: PlanV1, forecast?: readonly PlanForecast[]): string[]`. Cột `tier` in `tier ?? '—'`. Cột `model` in:
  - `<model> (<modelSource>)` khi có `model`;
  - `auto (<tier>)` khi `modelSource === 'auto'`;
  - `—` cho các trường hợp còn lại.
  - Không có `forecast` thì in `—` ở cả hai cột.
- `formatPlanSummary(version: number, plan: PlanV1, forecast?: readonly PlanForecast[]): string`. Mỗi subtask in `complexity: <c> | tier: <tier ?? '—'> | model: <như trên>`. `structuredContent` của `orchestra_get_plan` thêm `forecast`.
- `cli/run.ts:198`: gọi `client.call('plan.forecast', { taskId, version: proposed.version })` trước khi render. Gọi lỗi → render không có forecast, không chặn duyệt plan.

- [x] **Step 1: Test đỏ trong `plan-forecast.test.ts`**. Mỗi quy tắc một test, gồm:
  - `'a task pin wins and is labelled task'` → `{ model: 'm', modelSource: 'task' }`.
  - `'modelByKind shows as config for an agent without modelTiers, tier null'`.
  - `'a tiered agent without a set model shows auto with the tier from complexity'`: `complexity: 'high'` → `tier: 'quality'`, `modelSource: 'auto'`, không có `model`.
  - `'preferredModel is ignored for an agent without modelTiers'`.
  - `'an agent with only model shows it as default'`.
  - `'missing complexity counts as medium'`.
- [x] **Step 2: Test đỏ cho phần hiển thị**
  - `render.test.ts`:
    - Cập nhật test `renderPlanTable` sang tham số `forecast`.
    - Thêm `'renders the forecast model and tier columns'`: forecast `{ tier: 'balanced', modelSource: 'auto' }` → dòng chứa `balanced` và `auto (balanced)`.
  - `rpc/server.test.ts`, `'plan.forecast returns the pinned model for each subtask'`.
  - `mcp/server.test.ts`, `'orchestra_get_plan shows the pinned model'`:
    - Task có pin `implement`.
    - Text chứa `model: <m> (task)`.
    - `structuredContent.forecast` có độ dài bằng số subtask.
- [x] **Step 3: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/plan-forecast.test.ts packages/core/src/cli packages/core/src/rpc packages/core/src/mcp`
- [x] **Step 4: Cài đặt theo Interfaces.** Xoá logic dự báo cũ trong `renderPlanTable` và `formatPlanSummary`; hai hàm này chỉ còn định dạng.
- [x] **Step 5: Chạy lại lệnh ở Step 3,** rồi `pnpm typecheck`. Kỳ vọng: PASS.
- [x] **Step 6: Commit** `MS.R5: plan.forecast computes complexity, tier and model per subtask for CLI and MCP`

---

### Task 6: Sửa nhỏ: schema MCP, dòng `run.started`, fallback của mock-agent (phát hiện 2, 3, 9)

**Files:**
- Modify: `packages/core/src/mcp/server.ts:61-66`
- Modify: `packages/core/src/orchestrator/run-manager.ts:258-276`
- Modify: `packages/core/src/cli/render.ts:81-82`
- Modify: `packages/mock-agent/src/scenario-select.ts:51-62`
- Test: `packages/core/src/mcp/server.test.ts`, `packages/core/src/orchestrator/run-manager.test.ts`, `packages/core/src/cli/render.test.ts`, `packages/mock-agent/src/scenario-select.test.ts` (tạo nếu chưa có)

**Interfaces và hành vi:**
- **Phát hiện 2:** `models: z.partialRecord(z.enum([...RUN_KINDS, 'all']), z.object({ agent: z.string().optional(), model: z.string() })).optional()`.
- **Phát hiện 3**, `run.started` payload:
  - Có `fallbackFrom` và run trước tồn tại → luôn có `oldModel: string | null`. Giá trị là `prevRun.model ?? prevRun.modelRequested ?? null`; `null` nghĩa là model mặc định của agent.
  - Run trước không tồn tại → không có `oldModel`.
  - Trong `render.ts`:
    - `'oldModel' in payload` → ` · switched from ${oldModel ?? 'default'}`.
    - Chỉ có `fallbackFrom` → ` · switched model`.
    - **Không bao giờ in `fallbackFrom`**, vì đó là run ID.
- **Phát hiện 9:** fallback sang `models.json|plan.json|implement.json|review.json` **chỉ khi `ORCHESTRA_TASK.md` không tồn tại** (kiểm bằng `existsSync`). File có nhưng hỏng (thiếu front-matter, `round` sai…) → ném `ScenarioError` như trước MS.11.

- [x] **Step 1: Test đỏ**
  - `mcp/server.test.ts`, `'orchestra_create_task publishes models with no required kinds'`:
    - Lấy tool schema qua `listTools` của client MCP trong test.
    - `inputSchema.properties.models.required` là `undefined`.
  - `run-manager.test.ts`, `'run.started carries oldModel null when the previous run used the agent default'`.
  - `render.test.ts`:
    - `'run.started prints switched from default for a null oldModel'`.
    - `'run.started never prints the fallbackFrom run id'`: payload chỉ có `fallbackFrom: '01ABC'` → dòng không chứa `01ABC`, có chứa `switched model`.
  - `scenario-select.test.ts`:
    - `'falls back to plan.json when ORCHESTRA_TASK.md is missing'`.
    - `'throws ScenarioError for an ORCHESTRA_TASK.md without front-matter'`: thư mục có cả `plan.json`.
- [x] **Step 2: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/mcp packages/core/src/orchestrator/run-manager.test.ts packages/core/src/cli/render.test.ts packages/mock-agent`
- [x] **Step 3: Cài đặt theo phần hành vi ở trên.**
- [x] **Step 4: Chạy lại lệnh ở Step 2,** rồi `npx vitest run e2e/core/models.test.ts` (fallback mock-agent phải còn đủ cho e2e). Kỳ vọng: PASS.
- [x] **Step 5: Commit** `MS.R6: MCP models schema optional per kind, readable model switch line, mock-agent falls back only on a missing task file`

---

### Task 7: `exclude` của `pickReviewer` theo cặp (phát hiện 10; quyết định 7)

**Files:**
- Modify: `packages/core/src/orchestrator/scheduler.ts:113-205` (`pickReviewer` và docstring)
- Test: `packages/core/src/orchestrator/scheduler.test.ts` (sửa test của `11fbd75` ở dòng ~778), `packages/core/src/orchestrator/review-engine.test.ts`

**Hành vi:**
- Trước khi chuẩn hoá, tách `options.exclude` thành:
  - `wholeAgents: Set<string>` gồm các phần tử chuỗi;
  - `pairs: { agentId; model: string | null }[]` gồm các phần tử object.
- `wholeAgents.has(agentId)` → bỏ qua agent.
- Model khác `null` của các cặp thuộc agent → truyền vào `selector.select({ exclude })`.
- Sau `select`, loại nếu có cặp trùng đúng `e.agentId === agentId && e.model === sel.model` (bao gồm cả `null === null`). Đây là chỗ duy nhất xử lý cặp `null`.
- Bỏ điều kiện `|| !cfg.modelTiers`. Agent không có `modelTiers` có model cấu hình `x` bị loại vẫn được chọn lại với model mặc định `y`, theo spec §6.3.
- Docstring nêu đủ hai dạng phần tử.
- Giữ phần `model-selector.ts` của `11fbd75` (`pair_conflict` khi model mặc định đang cooldown), không đổi.

- [x] **Step 1: Sửa và thêm test trong `scheduler.test.ts`**
  - Thay test `'excludes whole agent when excluded by agentId or model null even with modelTiers'` bằng ba test:
    - `'a string exclude removes the whole agent'`: giữ nguyên phần `byId` → `undefined`. Thêm assertion đối chứng: không có `exclude` → `toMatchObject({ agentId: '9router' })`.
    - `'a null-model pair excludes only the default pair of a tiered agent'`: `exclude: [{ agentId: '9router', model: null }]` → `toMatchObject({ agentId: '9router', model: 'cx/y' })`.
    - `'a model pair of an agent without modelTiers falls back to its default model'`:
      - Agent `r` có `modelByKind.review = 'x'`, `model = 'y'`.
      - `pickReviewer(sub, impl, { exclude: [{ agentId: 'r', model: 'x' }], agentId: 'r' })` → `toMatchObject({ agentId: 'r', model: 'y' })`.
- [x] **Step 2: Test trong `review-engine.test.ts`**
  - `'a tiered reviewer that failed on its default model is tried again on a tier model'`:
    - Lần đầu mọi model trong tier đang cooldown, reviewer chạy với `model: null` và lỗi `invalid_review`.
    - Hết cooldown, lần chọn tiếp theo chạy cùng agent với model trong tier.
    - Subtask không `blocked`.
- [x] **Step 3: Chạy và xác nhận đỏ**
  Chạy: `npx vitest run packages/core/src/orchestrator/scheduler.test.ts packages/core/src/orchestrator/review-engine.test.ts`
- [x] **Step 4: Cài đặt theo phần hành vi ở trên.**
- [x] **Step 5: Chạy lại lệnh ở Step 3,** rồi `npx vitest run packages/core/src/orchestrator`. Kỳ vọng: PASS.
- [x] **Step 6: Commit** `MS.R7: pickReviewer excludes whole agents only by id and tried pairs exactly`

---

### Task 8: Kiểm toàn bộ và cập nhật tài liệu

**Files:**
- Modify: `docs/handover-ms.md` §5: đánh dấu từng phát hiện là đã sửa, kèm commit; thêm dòng `MS.R1–R7` vào bảng trạng thái.
- Modify: `docs/usage-9router.md`, chỉ khi output CLI đã mô tả trong đó thay đổi (bảng plan, dòng "switched from"); thêm một câu về agent ghim (quyết định 1).
- Modify: `docs/decisions.md`: một mục ngắn ghi quyết định 1, 2, 5 và 7 của plan này.

- [x] **Step 1:** chạy `pnpm typecheck && pnpm lint && pnpm test`. Kỳ vọng: cả ba exit 0. Ghi số file và số test pass vào handover §5.
- [x] **Step 2:** cập nhật ba tài liệu ở trên.
- [x] **Step 3: Commit** `MS.R8: record review fixes in handover, decisions and 9router usage`

---

## Ngoài phạm vi, cần người dùng quyết

Không làm trong plan này. Ghi lại để hỏi người dùng.

1. **Model mặc định đang cooldown** (`model-selector.ts` bước 5). Selector trả `model: null`, nên session không đặt model và agent chạy model mặc định của chính nó, rất có thể chính là model vừa lỗi. Có hai cách:
   - (a) trả lỗi để luồng hiện có chờ hoặc giao agent khác;
   - (b) giữ nguyên như hiện nay.
2. Gom phần kiểm `pair_conflict` lặp ở bước 5 của `model-selector.ts`, và tính sẵn chỉ số `modelTiers` thay vì gọi `Object.keys` trong comparator. Đây là dọn dẹp, không đổi hành vi.
3. Các lỗi nhỏ còn để lại từ review MS.7/MS.8, ghi trong lịch sử ledger cũ (ledger đã bị xoá khỏi đĩa).
