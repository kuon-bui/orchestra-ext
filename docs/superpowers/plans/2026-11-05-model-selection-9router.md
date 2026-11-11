# Model Selection per Run Kind (+ 9router-acp) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every run executes on an explicit, recorded model chosen from (in order) a task-creation pin, the planner's per-subtask suggestion, config, a complexity-based auto suggestion, or the agent default, so a model-selecting ACP agent such as 9router-acp can serve as planner, implementer and reviewer.

**Architecture:**
- A pure `model-catalog` module (tiers and providers) and a `ModelSelector` (precedence, tiers, cooldown, switch budget) decide the model.
- `AcpSession` applies the model with `session/set_config_option` and verifies `currentValue`.
- `RunManager` records the requested and actual model and its source.
- Scheduler and ReviewEngine reason about `(agentId, model)` pairs instead of agent ids.
- Automatic suggestion is opt-in per agent: it is on only for agents that declare `modelTiers`.

**Tech Stack:**
- Node ≥24 with TypeScript run via type stripping.
- Vitest.
- `@agentclientprotocol/sdk@2.0.2` (`session/set_config_option`, `config_option_update`).
- ajv JSON Schemas in `@orchestra/protocol`.
- `node:sqlite` migrations.

**Spec:** `docs/superpowers/specs/2026-11-05-model-selection-9router-design.md` (approved 2026-11-05). Read it before any task. Section numbers below (§n) refer to it.

## Global Constraints

- `docs/conventions.md` is binding.
  - ESM, `.ts` imports, no `enum`/`namespace`/parameter properties.
  - Exact dependency pins.
  - Done means `pnpm typecheck && pnpm test && pnpm lint` all pass.
  - Windows-safe tests.
  - No test calls a real agent or the network.
- Commits: prefix `MS.<n>: `. End every message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Run kinds are exactly `plan | implement | review | fix | integrate_fix` (`RunKind` in `packages/protocol/src/states.ts`).
- Tiers are exactly `quality | balanced | fast`. Complexity is exactly `low | medium | high`; a missing value means `medium`.
- `modelSource` values are exactly `task | plan | config | auto | default` (§4).
- Automatic suggestion (levels 2 and 4) only applies to agents whose config has `modelTiers` (§3.3). Agents without it never change model unless the user wrote one (levels 1, 3, 5).
- Model identifiers sent to an agent are the option `value`, never its `name`.
- Run error reasons are exactly `model_unavailable`, `model_mismatch` and `model_unsupported`.
- Model cooldown defaults to 600 s (`limits.modelCooldownSec`). There are at most 3 model switches per key `(taskId, subtaskId|null, kind)`, and the counter does not reset when the agent changes.
- Provider prefixes: `cx→openai`, `cc→anthropic`, `ds→deepseek`, `gemini→google`, `qw→alibaba`; an unknown prefix is its own provider. Without a model, use the existing `claude→anthropic`, `codex→openai`, `agy→google`, else the agent id.
- Orchestra never reads 9router-acp's config or API key. No test or script copies credentials.
- Do not modify `packages/web-ui` or `packages/vscode` (P2 is paused).

## Review Focus

1. **A model id containing `/`, or an unknown model given at task creation** (e.g. `--model implement=ds/deepseek-v4-flash` when two agents list it, or a typo). Expect an `InvalidParams` error naming the candidates or the unknown model, and no task created. Pinned in Task 9.
2. **An agent whose `configOptions` group its model choices** (`SessionConfigSelectGroup[]`) **or that reports no model option at all.** Expect grouped options to be flattened. With no option: `model` unset sends nothing; `model` set ends the run `model_unsupported`. Pinned in Task 3.
3. **Every model of the chosen tier is cooling down.** Expect the selector to try higher tiers, then lower ones, then level 5. It must never return a cooled model from a soft level. Pinned in Task 5.
4. **The implementer and the configured `modelByKind.review` resolve to the same pair**, e.g. one 9router agent with `model` only. Expect the review not to run on the same pair: the next candidate is chosen, or the subtask is `blocked` with `no_reviewer`. Pinned in Task 6.
5. **The harness switches model mid-run** (`config_option_update`). Expect the run to continue, a `run.model_changed` event, `runs.model` updated and `runs.model_requested` unchanged. Pinned in Task 4.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/protocol/src/schemas/config.v1.json`, `plan.v1.json`, `types.ts`, `rpc.ts`, `agent.ts`, `states.ts` | New fields and types (Task 1) |
| `packages/core/src/store/migrations/007_run_models.sql`, `store/repos.ts` | Persistence (Task 1) |
| `packages/core/src/config/load.ts`, `agents/registry.ts` | Carry model config into `AgentConfig` (Task 1) |
| `packages/core/src/policy/permission-broker.ts`, `workspace/workspace-manager.ts` | `allow_always`→`allow_once`, exclude (Task 2) |
| `packages/core/src/agents/model-catalog.ts` (new) | Tier and provider rules, pure (Task 2) |
| `packages/core/src/agents/acp/acp-session.ts`, `acp-adapter.ts`, `update-mapper.ts`, `agents/errors.ts`, `packages/mock-agent/src/*` | Apply, verify and discover models (Task 3) |
| `packages/core/src/orchestrator/run-manager.ts`, `run-outcome.ts`, `agents/registry.ts`, `rpc/server.ts` (`agents.list`) | Record models and expose agent models (Task 4) |
| `packages/core/src/orchestrator/model-selector.ts` (new) | Precedence, tiers, cooldown, switch budget (Task 5) |
| `packages/core/src/orchestrator/scheduler.ts`, `review-engine.ts` | Pair-based reviewer and `preferredModel` preference (Task 6) |
| `packages/core/src/orchestrator/failure-policy.ts`, `implement-flow.ts`, `engine.ts`, `planner.ts`, `integrator.ts` | Model per run and switching on failure (Task 7) |
| `packages/core/src/orchestrator/context-builder.ts`, `prompts/plan.md`, `plan-validate.ts` | Planner sees models; validation (Task 8) |
| `packages/core/src/orchestrator/model-pins.ts` (new), `task-service.ts`, `rpc/server.ts` | `task.create` pins (Task 9) |
| `packages/core/src/cli/run.ts`, `render.ts`, `render-event.ts`, `agents.ts`, `mcp/server.ts`, `mcp/formatters.ts` | CLI and MCP surface (Task 10) |
| `e2e/core/models.test.ts` (new), `e2e/fixtures/...`, `docs/decisions.md`, `docs/usage-9router.md` (new) | E2E and docs (Task 11) |

---

### Task 1: Protocol, config and storage fields

**Files:**
- Modify: `packages/protocol/src/schemas/config.v1.json`, `packages/protocol/src/schemas/plan.v1.json`, `packages/protocol/src/types.ts`, `packages/protocol/src/rpc.ts`, `packages/protocol/src/agent.ts`, `packages/protocol/src/states.ts`
- Create: `packages/core/src/store/migrations/007_run_models.sql`
- Modify: `packages/core/src/store/repos.ts`, `packages/core/src/config/load.ts` (`buildRegistryAgentConfigs`), `packages/core/src/agents/registry.ts` (`AgentConfig`)
- Test: `packages/protocol/src/validate.test.ts`, `packages/core/src/store/store.test.ts`, `packages/core/src/agents/registry-config.test.ts`

**Interfaces:**
- Produces, in `states.ts`:
  - `MODEL_TIERS = ['quality','balanced','fast'] as const; type ModelTier`
  - `COMPLEXITIES = ['low','medium','high'] as const; type Complexity`
  - `MODEL_SOURCES = ['task','plan','config','auto','default'] as const; type ModelSource`
- Produces, in `types.ts`:
  - `AgentConfigV1` gains `modelTiers?: Record<string, { tier: ModelTier; provider?: string }>` and `modelByKind?: Partial<Record<RunKind, string>>`.
  - `ConfigV1.limits` gains `modelCooldownSec?: number`.
  - `PlanSubtaskV1` gains `complexity?: Complexity` and `preferredModel?: string`.
- Produces, in `rpc.ts`:
  - `type ModelPin = { agent?: string; model: string }`
  - `type ModelPins = Partial<Record<RunKind, ModelPin>>`
  - `TaskRecord.models?: ModelPins`
  - `RunRecord` gains `model?: string`, `modelRequested?: string`, `modelSource?: ModelSource`.
  - `task.create` params gain `models?: ModelPins`.
  - `AgentInfo` gains `models?: AgentModelInfo[]`, where `type AgentModelInfo = { id: string; tier?: ModelTier; provider: string; cooldownUntil?: number }`.
- Produces, in `agent.ts`:
  - `HealthStatus.models?: string[]`
  - A new `AgentEvent` variant: `{ kind: 'model_changed'; model: string }`.
- Produces: the registry's `AgentConfig` gains `model?: string`, `modelTiers?: AgentConfigV1['modelTiers']` and `modelByKind?: AgentConfigV1['modelByKind']`, copied by `buildRegistryAgentConfigs`.

- [ ] **Step 1: Write failing tests**

In `validate.test.ts`:
- `config.v1 accepts modelTiers, modelByKind and limits.modelCooldownSec`: accepts `{version:1, agents:{r:{transport:'acp',command:'x',modelTiers:{'cx/gpt-6-luna':{tier:'quality'}},modelByKind:{plan:'cx/gpt-6-luna'}}}, limits:{modelCooldownSec:60}}`.
- `config.v1 rejects an unknown tier and an unknown run kind in modelByKind`: rejects `tier:'best'` and `modelByKind:{deploy:'x'}`.
- `plan.v1 accepts complexity and preferredModel, rejects complexity "huge"`.

In `store.test.ts`:
- `runs round-trip model, modelRequested, modelSource`: insert a run with `model:'ds/x'`, `modelRequested:'ds/x'`, `modelSource:'auto'`, then `get` returns them.
- `tasks round-trip models pins`: `{ plan: { agent: '9router', model: 'cx/gpt-6-luna' } }`.

In `registry-config.test.ts`:
- `buildRegistryAgentConfigs copies model, modelTiers, modelByKind`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/protocol/src/validate.test.ts packages/core/src/store/store.test.ts packages/core/src/agents/registry-config.test.ts`
Expected: FAIL. The schema rejects the new properties (`additionalProperties: false`) and the repo fields are missing.

- [ ] **Step 3: Implement the fields**

- Add the three `as const` lists to `states.ts`, export them from the protocol index, and add the types above.
- Schema: `modelTiers` is `additionalProperties: { type: object, required: [tier], additionalProperties: false, properties: { tier: { enum: [...] }, provider: { type: string, minLength: 1 } } }`. `modelByKind` is an object whose `propertyNames` are the five run kinds and whose values are non-empty strings. `limits.modelCooldownSec` is an integer ≥ 1.
- Migration `007_run_models.sql`:
  ```sql
  ALTER TABLE runs ADD COLUMN model TEXT;
  ALTER TABLE runs ADD COLUMN model_requested TEXT;
  ALTER TABLE runs ADD COLUMN model_source TEXT;
  ALTER TABLE tasks ADD COLUMN models_json TEXT;
  ```
  Map them in `RUN_FIELDS` (`plain`) and `TASK_FIELDS` (`models: json('models_json')`).
- `scripts/build-sea.mjs` already embeds every migration file; confirm `007` is picked up by `readMigrations`.

- [ ] **Step 4: Run the tests and confirm they pass, then run the gate**

Run: the same vitest command, then `pnpm typecheck`.
Expected: PASS. Typecheck may flag exhaustive switches over `AgentEvent` (`update-mapper`, `render-event`, `run-manager`, mock-agent). Add a no-op `case 'model_changed'` where a switch must be exhaustive; Task 4 gives it its real handling.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol packages/core/src/store packages/core/src/config/load.ts packages/core/src/agents/registry.ts packages/core/src/agents/registry-config.test.ts
git commit -m "MS.1: protocol, config and storage fields for per-run models"
```

---

### Task 2: Model catalog, plus the permission-file guard

**Files:**
- Create: `packages/core/src/agents/model-catalog.ts`, `packages/core/src/agents/model-catalog.test.ts`
- Modify: `packages/core/src/orchestrator/scheduler.ts:19-22` (remove local `PROVIDERS`/`providerOf`, re-export from the catalog), `packages/core/src/policy/permission-broker.ts` (`onPermission`, `ask` branch), `packages/core/src/workspace/workspace-manager.ts:7` (`WORKTREE_EXCLUDES`)
- Test: `packages/core/src/policy/permission-broker.test.ts`, `packages/core/src/workspace/workspace-manager.test.ts`

**Interfaces:**
- Consumes: `AgentConfig` (Task 1).
- Produces:
  - `autoModelsEnabled(cfg: Pick<AgentConfig,'modelTiers'>): boolean`: true iff `modelTiers` is defined. An empty object counts as enabled.
  - `tierOf(cfg: Pick<AgentConfig,'modelTiers'>, model: string): ModelTier | undefined`: the `modelTiers` entry first, then the default pattern table. Always `undefined` when auto is not enabled.
  - `providerOf(agentId: string, model?: string | null, cfg?: Pick<AgentConfig,'modelTiers'>): string`
  - `DEFAULT_TIER_PATTERNS: readonly { glob: string; tier: ModelTier }[]`

- [ ] **Step 1: Write failing tests**

In `model-catalog.test.ts`:
- `default patterns, first match wins`, with this exact table:

  | model | tier |
  |---|---|
  | `gemini/gemini-3.5-flash-lite` | `fast` |
  | `cc/claude-haiku-4-5-20251001` | `fast` |
  | `cx/gpt-5-mini` | `fast` |
  | `cc/claude-opus-5` | `quality` |
  | `gemini/gemini-3-pro` | `quality` |
  | `cx/gpt-6-luna` | `quality` |
  | `cc/claude-sonnet-5` | `balanced` |
  | `gemini/gemini-3.8-flash` | `balanced` |
  | `ds/deepseek-v4-flash` | `balanced` |
  | `xx/unknown-model` | `undefined` |

- `modelTiers entry beats the pattern table`: `ds/deepseek-v4-flash` with `{tier:'fast'}` → `fast`.
- `tierOf is undefined for every model when modelTiers is absent` (opt-in, §3.3).
- `providerOf`:
  - `('9router','cx/gpt-6-luna')` → `openai`; `('9router','ds/x')` → `deepseek`; `('9router','gemini/x')` → `google`; `('9router','cc/x')` → `anthropic`; `('9router','qw/x')` → `alibaba`; `('9router','zz/x')` → `zz`.
  - A model without a prefix (`'sonnet'`) for `claude` → `anthropic`.
  - `('claude', undefined)` → `anthropic`; `('codex', null)` → `openai`; `('custom')` → `custom`.
  - `modelTiers[model].provider` overrides all of the above.

In `permission-broker.test.ts`:
- `a user allow_always answer is sent to the agent as its allow_once option`. The request offers both kinds and the user answers the `allow_always` option. Assert the returned `optionId` is the `allow_once` option's id, and that a second identical command in the same task is auto-allowed by policy (the allowlist still updated).
- `allow_always is passed through with a warning when the request has no allow_once option`.

In `workspace-manager.test.ts`:
- `WORKTREE_EXCLUDES contains .claude/settings.local.json`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/agents/model-catalog.test.ts packages/core/src/policy/permission-broker.test.ts packages/core/src/workspace/workspace-manager.test.ts`
Expected: FAIL, because the module is missing and the broker returns the `allow_always` id.

- [ ] **Step 3: Implement `model-catalog.ts` and the two fixes**

Default patterns, matched case-insensitively with `picomatch` (already a dependency), in this order:
- `*flash-lite*`, `*haiku*`, `*-mini*`, `*nano*` → `fast`
- `*opus*`, `*-pro*`, `*gpt-6-luna*` → `quality`
- `*sonnet*`, `*flash*` → `balanced`

Prefix is the text before the first `/`.

Broker, `ask` branch of `onPermission`: when `option.kind === 'allow_always'`, answer `pick(['allow_once'])?.optionId`. If there is none, keep the original option and log a warning with `logger.warn('permission: no allow_once option, passing allow_always', { requestId })`.

- [ ] **Step 4: Run the tests and confirm they pass; also run `npx vitest run packages/core/src/orchestrator/scheduler.test.ts`**

Expected: PASS (`providerOf` re-export keeps the scheduler tests green).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/agents/model-catalog.ts packages/core/src/agents/model-catalog.test.ts packages/core/src/orchestrator/scheduler.ts packages/core/src/policy packages/core/src/workspace
git commit -m "MS.2: model catalog, allow_once for allow_always answers, exclude harness permission file"
```

---

### Task 3: Apply, verify and discover models in the ACP session (with mock-agent support)

**Files:**
- Modify: `packages/mock-agent/src/scenario.ts`, `packages/mock-agent/src/agent.ts`
- Modify: `packages/core/src/agents/acp/acp-session.ts` (`newSession`, new `applyModel`), `acp-adapter.ts` (`open`, `healthCheck`), `update-mapper.ts`, `packages/core/src/agents/errors.ts`
- Test: `packages/mock-agent/src/index.test.ts`, `packages/core/src/agents/acp/acp-adapter.test.ts`, `update-mapper.test.ts`

**Interfaces:**
- Consumes: `SessionOptions.model` (already exists), the `AgentEvent` `model_changed` variant (Task 1).
- Produces:
  - `class ModelSelectionError extends Error { reason: 'model_unavailable' | 'model_mismatch' | 'model_unsupported'; requested: string; actual?: string; details?: unknown }` in `agents/errors.ts`.
  - `AgentSession.model?: string`: the model `currentValue` after open; `undefined` when the agent has no model option or reports `default`.
  - `AgentSession.models?: string[]`: the flattened option values, excluding `default`.
  - `HealthStatus.models` is filled by `healthCheck()` from the same `session/new`.
  - `update-mapper` maps `config_option_update` whose model option's `currentValue` differs from the last known one to `{ kind: 'model_changed', model }`. Any other `config_option_update` maps to `null`.
- Mock-agent scenario top-level gains:
  - `models?: string[]`: the select options of a `{ id:'model', category:'model' }` option; `currentValue` is the first.
  - `failModels?: string[]`: `set_config_option` returns a JSON-RPC error with `data.details`.
  - `fuzzyModels?: Record<string,string>`: setting the key answers with `currentValue` = the value.
  - `groupModels?: boolean`: returns the options as one `SessionConfigSelectGroup`.
- New mock step `switchModel: string`: emits `config_option_update` with that `currentValue`.

- [ ] **Step 1: Write failing tests**

In `acp-adapter.test.ts`, using the mock-agent:
- `startSession with model sets it and exposes session.model`: scenario `models:['a/x','b/y']`, `model:'b/y'` → `session.model === 'b/y'`; the transcript-side log of the mock shows `session/set_config_option` with `{configId:'model', value:'b/y'}`.
- `model unset sends no set_config_option and session.model is the current value`.
- `fuzzy match ends with ModelSelectionError model_mismatch`: `fuzzyModels:{'b/y':'b/y-2'}` → reason `model_mismatch`, `requested:'b/y'`, `actual:'b/y-2'`.
- `set error ends with model_unavailable and carries data.details`.
- `agent without a model option and model set → model_unsupported`; `model unset → session opens normally`.
- `grouped options are flattened`: `groupModels:true` → `session.models` lists all values.
- `healthCheck reports models`: `HealthStatus.models` equals the scenario list.

- `the echo of our own set_config_option does not yield model_changed`: the mock emits `config_option_update` with the requested value **before** answering `set_config_option`, which is what claude-agent-acp's `updateConfigOption` does. The prompt's event stream contains no `model_changed`.

In `update-mapper.test.ts`:
- `config_option_update with a new model currentValue → model_changed`; `same value → null`; `non-model option → null`.
- `usage_update carrying _meta["_claude/model"] different from the session model → only a usage event, never model_changed` (spec §8: background-model usage must not look like a switch).

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/agents/acp packages/mock-agent`
Expected: FAIL.

- [ ] **Step 3: Implement**

- Mock-agent: return `configOptions` from `session/new` when `models` is set. Handle `methods.agent.session.setConfigOption`; confirm the method name in the pinned SDK's `methods` export. A successful set first sends `config_option_update` with the new options, then answers. Implement the `switchModel` step.
- `AcpSession.newSession`: keep `res.configOptions`. Find the model option by `category === 'model'`, else `id === 'model'`. Flatten groups.
- `applyModel(model)`: send `session/set_config_option` `{ sessionId, configId, value: model }` through `startupCall`. Read the model option of the response's `configOptions`. If `currentValue !== model`, throw `model_mismatch`. A JSON-RPC error becomes `model_unavailable` with `details: error.data?.details`.
- `AcpAdapter.open`: call `applyModel` after `newSession`/`loadSession` when `opts.model` is set. If it throws, close the session (kill the process) and rethrow.
- `update-mapper`: track the last model value per session. `applyModel` sets that value to the requested model **before** sending the request, so the echo is ignored.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run packages/core/src/agents packages/mock-agent`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mock-agent packages/core/src/agents
git commit -m "MS.3: apply and verify session model via set_config_option; mock-agent model scenarios"
```

---

### Task 4: Record models on runs; expose agent models

**Files:**
- Modify: `packages/core/src/orchestrator/run-manager.ts` (`StartRunInput`, start path at ~l.191, `run.started` payload at ~l.249, event loop), `packages/core/src/orchestrator/run-outcome.ts` (`RunErrorKind`), `packages/core/src/agents/registry.ts` (health cache), `packages/core/src/rpc/server.ts` (`agents.list`)
- Test: `packages/core/src/orchestrator/run-manager.test.ts`, `run-outcome.test.ts`, `packages/core/src/agents/registry.test.ts`, `packages/core/src/rpc/*.test.ts` (the `agents.list` test)

**Interfaces:**
- Consumes: `ModelSelectionError`, `AgentSession.model`, `HealthStatus.models` (Task 3); `tierOf`, `providerOf` (Task 2).
- Produces:
  - `StartRunInput` gains `model?: string`, `modelSource?: ModelSource`, `fallbackFrom?: string` and `ignoredPreferredModel?: string`.
  - `RunErrorKind` gains `'model'`. A `ModelSelectionError` becomes `outcome.error = { kind: 'model', message: reason, detail: { reason, requested, actual, details } }`.
  - The `run.started` payload adds `model` (the requested one, or `null`), `modelSource`, `fallbackFrom?` and `ignoredPreferredModel?`.
  - New event `run.model_changed { from, to, reason: 'agent' }`.
  - `AgentRegistry.models(agentId: string): string[] | undefined`: from cached health.
  - `AgentRegistry.setCooldownView(fn: (agentId: string, model: string) => number | undefined)`: injected by the Engine in Task 7; used only for `agents.list`.
  - `agents.list` fills `AgentInfo.models` with `{ id, tier: tierOf(...), provider: providerOf(...), cooldownUntil }`.

- [ ] **Step 1: Write failing tests**

In `run-manager.test.ts`, with a mock adapter:
- `records modelRequested, modelSource and the actual model after open`: input `model:'b/y', modelSource:'auto'`. Assert the run row has `modelRequested 'b/y'`, `model 'b/y'`, `modelSource 'auto'`, and `run.started.payload.model === 'b/y'`.
- `a model_changed event updates runs.model, keeps modelRequested and emits run.model_changed` (Review Focus 5).
- `ModelSelectionError ends the run failed with error.kind 'model'` and `detail.reason === 'model_mismatch'`.
- `no model requested: runs.model is the session's current model or null`.

In `registry.test.ts`:
- `models() returns the probed list; undefined before probing`.

In the RPC test:
- `agents.list includes models with tier and provider for an agent with modelTiers, and models without tier for one without`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator/run-manager.test.ts packages/core/src/orchestrator/run-outcome.test.ts packages/core/src/agents/registry.test.ts packages/core/src/rpc`
Expected: FAIL.

- [ ] **Step 3: Implement as specified in the Interfaces block**

- Pass `model: input.model` into `adapter.startSession`. After it resolves, `store.runs.update(runId, { model: session.model ?? null })`.
- On a `model_changed` event, update `runs.model` and append `run.model_changed` in the same flush transaction as other output.
- `classifyRunEnd` maps `ModelSelectionError` before the generic `unavailable` mapping.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: the same command.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/run-manager.ts packages/core/src/orchestrator/run-manager.test.ts packages/core/src/orchestrator/run-outcome.ts packages/core/src/orchestrator/run-outcome.test.ts packages/core/src/agents/registry.ts packages/core/src/agents/registry.test.ts packages/core/src/rpc
git commit -m "MS.4: record requested/actual model per run; expose agent models"
```

---

### Task 5: ModelSelector

**Files:**
- Create: `packages/core/src/orchestrator/model-selector.ts`, `model-selector.test.ts`

**Interfaces:**
- Consumes: `tierOf`, `providerOf`, `autoModelsEnabled` (Task 2); `AgentConfig`; `ModelPins`, `Complexity`, `ModelSource`, `ModelTier` (Task 1).
- Produces:

```ts
export type SelectInput = {
  kind: RunKind;
  agentId: string;
  agent: Pick<AgentConfig, 'model' | 'modelTiers' | 'modelByKind'>;
  available?: readonly string[];          // registry.models(agentId); undefined = unknown
  pins?: ModelPins;                       // task.models
  subtask?: { complexity?: Complexity; preferredModel?: string; reviewRound: number };
  previousModel?: string | null;          // fix: the model of the last implement/fix run of the subtask
  escalate?: boolean;                     // fix round >= 2 or second conflict fix
  avoidProvider?: string;                 // review: provider of the implementer pair
  avoidPair?: { agentId: string; model: string | null }; // review: never return this pair
  exclude?: readonly string[];            // models already tried for this key
  activeRunsByModel?: (agentId: string, model: string) => number;
};
export type Selection =
  | { ok: true; model: string | null; source: ModelSource; ignoredPreferredModel?: string }
  | { ok: false; reason: 'pair_conflict' };  // only when avoidPair cannot be avoided on this agent

export class ModelSelector {
  constructor(opts: { clock: Pick<Clock, 'now'>; cooldownMs: () => number });
  select(input: SelectInput): Selection;
  coolDown(agentId: string, model: string): void;
  cooldownUntil(agentId: string, model: string): number | undefined;
  /** Remaining switches for the key; `consumeSwitch` returns false when none are left (max 3). */
  consumeSwitch(key: { taskId: string; subtaskId: string | null; kind: RunKind }): boolean;
}
export const targetTier: (kind: RunKind, complexity: Complexity | undefined, escalate: boolean, previousTier?: ModelTier) => ModelTier;
```

- [ ] **Step 1: Write failing tests**

`targetTier`:
- `plan → quality`; `integrate_fix → quality`.
- `implement`: `low→fast`, `medium→balanced`, `high→quality`, `undefined→balanced`.
- `review`: `low→balanced` (floor), `high→quality`.
- `fix` with `escalate`: one tier up from `previousTier` (`fast→balanced`, `balanced→quality`, `quality→quality`).

`select` precedence (§4):
- A task pin for the kind wins over everything: `source 'task'`, even when the model is cooling down or missing from `available`.
- The `all` pin is not a RunKind key. It is expanded by Task 9, so the selector only sees per-kind pins.
- `preferredModel` is used for `implement`/`fix` when auto is enabled and the model is available. For `review` it is ignored. For an agent without `modelTiers` it is ignored and returned as `ignoredPreferredModel`.
- `modelByKind` gives `source 'config'`.
- Auto picks a model of the target tier. Review prefers a provider ≠ `avoidProvider`. Fewer active runs first, then `modelTiers` declaration order.
- Without `modelTiers`, `source 'default'` and `model = agent.model ?? null`.

`select` fallback:
- Everything at the target tier cooling down → higher tier, then lower, then level 5 (Review Focus 3).
- `exclude` removes models; soft levels never return a cooled-down model.
- `fix` without `escalate` returns `previousModel` with the source of the original run (pass it through as `source`). With `previousModel === null`, return `model: null`.

`avoidPair`:
- Never returns the same `(agentId, model)` pair.
- An agent without `modelTiers` whose only candidate equals the pair → `{ ok:false, reason:'pair_conflict' }`.

Cooldown and switch budget:
- Expires after `cooldownMs()` via an injected clock.
- `consumeSwitch` returns `true` three times for one key, then `false`; a different `kind` has its own budget.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator/model-selector.test.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `ModelSelector` and `targetTier`**

Keep it pure apart from the two in-memory maps (cooldowns and switch counters). The candidate list for auto is:
- `available` when known; otherwise the keys of `modelTiers` plus `agent.model`.
- Keep only models where `tierOf` is defined.

Tier search order from target `t`: `t`, the tiers above `t` (ascending), then the tiers below `t` (descending).

- [ ] **Step 4: Run the tests and confirm they pass**

Run: the same command.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/model-selector.ts packages/core/src/orchestrator/model-selector.test.ts
git commit -m "MS.5: ModelSelector with precedence, complexity tiers, cooldown and switch budget"
```

---

### Task 6: Pair-based reviewer choice and the preferredModel preference

**Files:**
- Modify: `packages/core/src/orchestrator/scheduler.ts` (`pickReviewer`, `choose`), `packages/core/src/orchestrator/review-engine.ts` (`review`, `attempt`, `runReview`)
- Test: `packages/core/src/orchestrator/scheduler.test.ts`, `review-engine.test.ts`

**Interfaces:**
- Consumes: `ModelSelector`, `SelectInput` (Task 5); `providerOf` (Task 2); `AgentRegistry.models` (Task 4).
- Produces:
  - `type ReviewerChoice = { agentId: string; model: string | null; source: ModelSource }`.
  - `Scheduler.pickReviewer(subtask: Pick<SubtaskRecord,'id'|'taskId'>, implementer: { agentId: string; model: string | null }, options?: { exclude?: readonly { agentId: string; model: string | null }[] }): ReviewerChoice | undefined`.
  - `SchedulerOptions` gains `selector: ModelSelector` and `taskModels?: (taskId: string) => ModelPins | undefined`.
  - `choose` prefers an agent that is healthy, has a free slot, has `modelTiers` and lists the subtask's `preferredModel`. `preferredAgent` still wins when both are set.
  - ReviewEngine reads the implementer pair from the subtask's last succeeded `implement`/`fix` run (`agentId`, `model`). It passes `model` and `modelSource` to `runManager.start`. `tried` becomes a list of pairs.

- [ ] **Step 1: Write failing tests**

In `scheduler.test.ts`:
- `one agent, two models: implementer 9router:ds/x, reviewer 9router:cx/y is allowed` (`requireDifferentReviewer` true).
- `reviewer prefers another provider: implementer ds → reviewer picks cx over a second ds model`.
- `without modelTiers the old rule holds: claude implementer is never claude reviewer` (Review Focus 4 variant).
- `same pair is never chosen; modelByKind.review equal to the implement pair moves to the next candidate, none → undefined` (Review Focus 4).
- `exclude takes pairs`.
- `choose prefers an agent listing preferredModel when preferredAgent is unset`; `preferredAgent wins when both are set`.

In `review-engine.test.ts`:
- `review run receives model and modelSource from the selector`.
- `no reviewer pair left → subtask blocked no_reviewer with tried pairs in the payload`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator/scheduler.test.ts packages/core/src/orchestrator/review-engine.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Candidate reviewer pairs:
- For each healthy agent in `roles.reviewers` order with the reviewer role, ask `selector.select({ kind:'review', agentId, agent, available, pins, subtask, avoidProvider: providerOf(impl), avoidPair: impl, exclude: models tried on that agent })`.
- Drop `ok:false` results.
- Return the first pair whose provider differs from the implementer's, else the first pair.

Update the engine's construction of the Scheduler and ReviewEngine. The selector instance is created once in `Engine` (wired in Task 7; for this task construct it where the Scheduler is built).

- [ ] **Step 4: Run the tests and confirm they pass, then run all orchestrator tests**

Run: `npx vitest run packages/core/src/orchestrator`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/scheduler.ts packages/core/src/orchestrator/scheduler.test.ts packages/core/src/orchestrator/review-engine.ts packages/core/src/orchestrator/review-engine.test.ts packages/core/src/orchestrator/engine.ts
git commit -m "MS.6: reviewer chosen by (agent, model) pair; preferredModel steers implementer choice"
```

---

### Task 7: Model on every run; switch models on failure

**Files:**
- Modify: `packages/core/src/orchestrator/failure-policy.ts`, `implement-flow.ts` (`startRun`, failure switch at ~l.166-186), `engine.ts` (`startSubtask`, `reassign`, the Engine constructor), `planner.ts` (both `runManager.start` calls), `integrator.ts` (`startFixRun` and its caller), `review-engine.ts` (failure of a review run)
- Test: `failure-policy.test.ts`, `engine.test.ts`, `planner.test.ts`, `integrator.test.ts`, `review-engine.test.ts`

**Interfaces:**
- Consumes: `ModelSelector` (Task 5); `StartRunInput.model/modelSource/fallbackFrom/ignoredPreferredModel` and `error.kind 'model'` (Task 4).
- Produces:
  - `UPSTREAM_RE = /rate limit|429|quota|503|overloaded/i` replaces `RATE_LIMIT_RE` for classification. Keep the `RATE_LIMIT_RE` export as an alias for existing imports.
  - `RunFailure` gains `'model_failed'`. `classifyFailure` returns it when `error.kind === 'model'` and the reason is `model_unavailable` or `model_mismatch`. `model_unsupported` → `'failed'`.
  - `NextStep` gains `{ kind: 'switch_model' }`.
  - `nextStep(failure, outcome, counters, delays, ctx?: { modelSource?: ModelSource; switchAvailable: boolean })` returns `switch_model` for `model_failed`, or for `rate_limited` when `modelSource !== 'task'` and `switchAvailable`. Otherwise it keeps the existing behaviour. A pinned (`task`) model that fails with `model_failed` → `{ kind:'fail', reason:'model_unavailable' }`, which the engine maps to subtask `blocked` with reason `model_unavailable` (§6.3).
  - The Engine owns one `ModelSelector({ clock, cooldownMs: () => (config().limits?.modelCooldownSec ?? 600) * 1000 })` and calls `registry.setCooldownView(...)` with it.
  - Every `runManager.start` call site obtains `{ model, source }` from `selector.select` before starting:
    - `fix`: `previousModel` is the last implement/fix run's `model` of the subtask. `escalate` is `subtask.reviewRound >= 2` or the second conflict fix.
    - `plan`: `subtask` undefined.
    - `integrate_fix`: `subtask` undefined.
  - On `switch_model`: `selector.coolDown(agentId, failedModel)`, then `consumeSwitch(key)`, then select again with `exclude` including the failed model, then start a new run with `fallbackFrom: failedRunId`. This path does not touch `RetryCounters`.

- [ ] **Step 1: Write failing tests**

In `failure-policy.test.ts`:
- `model error kinds classify as model_failed; model_unsupported as failed`.
- `503 and overloaded classify as rate_limited`.
- `switch_model only for soft sources with budget left`.
- `task-pinned model failure → fail model_unavailable`.

In `engine.test.ts`, mock adapters with scenarios:
- `implement run gets the auto model for complexity high (quality) on an agent with modelTiers`.
- `rate-limited soft model → cooled down, next run on another model with fallbackFrom; RetryCounters untouched`.
- `three switches exhausted → existing reassign path; new agent gets a fresh selection but the counter stays exhausted`.
- `pinned implement model fails to set → subtask blocked model_unavailable`.
- `fix keeps the previous model; review_round 2 escalates one tier`.

In `planner.test.ts`:
- `plan run uses quality tier; switches model once on model_unavailable`.

In `integrator.test.ts`:
- `integrate_fix uses quality tier and records modelSource`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator`
Expected: the new tests FAIL; existing ones still pass.

- [ ] **Step 3: Implement**

- `implement-flow.ts` holds the current `{model, source}` and the failed models list for its key.
- `planner.ts` and `integrator.ts` each loop at most `1 + 3` times on `switch_model`.
- The ReviewEngine treats a `switch_model` result as another attempt with the same reviewer agent and a new model, before moving on to the next reviewer pair.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run packages/core/src/orchestrator`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator
git commit -m "MS.7: select a model for every run kind and switch models on model or upstream failure"
```

---

### Task 8: Planner sees the models; plan validation

**Files:**
- Modify: `packages/core/src/orchestrator/context-builder.ts` (`BuildTaskFileInput`, new `modelsSection`), `prompts/plan.md`, `plan-validate.ts`, `planner.ts` (pass models into the task file and into validation)
- Test: `context-builder.test.ts` (snapshot), `prompts.test.ts` (snapshot), `plan-validate.test.ts`, `planner.test.ts`

**Interfaces:**
- Consumes: `AgentRegistry.models`, `tierOf`, `providerOf`, `ModelSelector.cooldownUntil`.
- Produces:
  - `BuildTaskFileInput.availableModels?: { agentId: string; roles: AgentRole[]; models: { id: string; tier: ModelTier; provider: string }[] }[]`. It is only rendered for `runKind === 'plan'`, under the heading `## Available models`. It lists only agents with `modelTiers` that have the implementer or reviewer role, and only models not cooling down.
  - `validatePlanSemantics(plan, opts?: { knownModels?: ReadonlySet<string> })` returns `warnings.models: { key: string; preferredModel: string; reason: 'unknown_model' }[]` and a plan copy without those `preferredModel` values. The planner saves the cleaned plan; the warnings go into the `plan.proposed` payload next to `overlaps`.
  - `prompts/plan.md` gains, in this exact meaning (wording may vary):
    - Set `complexity` (`low|medium|high`) for every subtask. It means difficulty, not size.
    - Set `preferredModel` only with a concrete reason, and only to a model listed under "Available models".

- [ ] **Step 1: Write failing tests**

- `context-builder`: `plan task file lists available models with tier and provider`, and `implement task file has no models section`. Update snapshots.
- `plan-validate`: `unknown preferredModel removed with a models warning`; `known one kept`; `no knownModels → nothing removed`.
- `planner`: `plan.proposed payload carries warnings.models`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator/context-builder.test.ts packages/core/src/orchestrator/prompts.test.ts packages/core/src/orchestrator/plan-validate.test.ts packages/core/src/orchestrator/planner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement as specified**

- [ ] **Step 4: Run the tests and confirm they pass**

Run: the same command (with `-u` only for the snapshots you intentionally changed, then inspect the snapshot diff).
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator
git commit -m "MS.8: planner receives available models, sets complexity; drop unknown preferredModel"
```

---

### Task 9: Model pins at task creation

**Files:**
- Create: `packages/core/src/orchestrator/model-pins.ts`, `model-pins.test.ts`
- Modify: `packages/core/src/orchestrator/task-service.ts` (`CreateTaskInput`, `createTask`), `packages/core/src/rpc/server.ts:423-435` (`task.create`), `task.get` read model (already returns `TaskRecord`; confirm `models` is included)
- Test: `task-service.test.ts`, the RPC server test for `task.create`

**Interfaces:**
- Consumes: `ModelPins`, `RUN_KINDS` (Task 1); `AgentRegistry.config/models` (Task 4).
- Produces:
  - `type RawPins = Partial<Record<RunKind | 'all', { agent?: string; model: string }>>`.
  - `resolvePins(raw: RawPins, ctx: { agents: (id: string) => AgentConfig | undefined; ids: () => string[]; models: (id: string) => readonly string[] | undefined; requireDifferentReviewer: boolean }): ModelPins`. It throws `OrchestraError(InvalidParams, message, { kind, ... })`.
  - Rules (§4):
    - `all` expands to `plan|implement|fix|integrate_fix` (not `review`). An explicit kind beats `all`.
    - `fix.agent` set → error `fix pins accept a model only`.
    - Pin agent unknown, or lacking the role for the kind → error. Roles: `plan→planner`, `review→reviewer`, others → `implementer`.
    - Agent omitted: the model must belong to exactly one agent, looking at `models(id)` and then the keys of `modelTiers`. Zero → `unknown model "<m>"`; several → `model "<m>" is offered by <a>, <b>: write <agent>:<model>`.
    - The agent is known and the health model list is known, but the model is not in it → `model "<m>" is not offered by <agent>`. When the list is unknown, accept.
    - `requireDifferentReviewer` and the `review` pin pair equals the `implement` pin pair → error.
  - `CreateTaskInput.models?: RawPins`. `createTask` stores `resolvePins(...)` in `tasks.models_json` before the task row is created, so a failed validation leaves no task. The idempotent path with `clientRequestId` returns the existing task without validating again.
  - Engine/Scheduler/ReviewEngine read the pins via `taskService.getTask(id).task.models` (the `taskModels` hook from Task 6).

- [ ] **Step 1: Write failing tests**

In `model-pins.test.ts`, one test per rule above. Include Review Focus 1:
- the ambiguous `ds/deepseek-v4-flash` across two agents;
- a typo model;
- a model id containing `/` and a tag after `:` inside the model part. For example, agent `9router` with model `ds/a:latest` given as `9router:ds/a:latest` resolves the agent and keeps `ds/a:latest` as the model. Parsing lives in the CLI (Task 10), but `resolvePins` must accept such a model unchanged.

In `task-service.test.ts`:
- `createTask stores resolved pins; invalid pins create no task`.

In the RPC test:
- `task.create with models returns InvalidParams for an ambiguous model`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/orchestrator/model-pins.test.ts packages/core/src/orchestrator/task-service.test.ts packages/core/src/rpc`
Expected: FAIL.

- [ ] **Step 3: Implement as specified**

- [ ] **Step 4: Run the tests and confirm they pass**

Run: the same command.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/model-pins.ts packages/core/src/orchestrator/model-pins.test.ts packages/core/src/orchestrator/task-service.ts packages/core/src/orchestrator/task-service.test.ts packages/core/src/rpc
git commit -m "MS.9: validate and store per-kind model pins at task creation"
```

---

### Task 10: CLI and MCP surface

**Files:**
- Modify: `packages/core/src/cli/run.ts` (args at ~l.55, `task.create` call at ~l.379, usage text at ~l.29), `cli/render.ts` (plan table), `cli/render-event.ts` (`run.started`, `run.model_changed`), `cli/agents.ts`, `packages/core/src/mcp/server.ts` (`orchestra_create_task`, `orchestra_get_plan`, `orchestra_get_status`, `orchestra_list_agents`), `mcp/formatters.ts`
- Test: `cli/run.test.ts` (arg parsing), `cli/render.test.ts`, `cli/render-event.test.ts`, the MCP in-process suite

**Interfaces:**
- Consumes: `RawPins` (Task 9); the `run.started` / `run.model_changed` payloads (Task 4); `AgentInfo.models` (Task 4); `targetTier` (Task 5).
- Produces:
  - `parseModelFlag(values: string[], agentIds: readonly string[]): RawPins` in `cli/run.ts`, exported for tests.
    - Format: `<kind>=<rest>`, where kind is in `RUN_KINDS ∪ {all}`.
    - `<rest>` is `<agent>:<model>` only when the text before the first `:` is a known agent id. Otherwise the whole of `<rest>` is the model.
    - Repeating a kind is an error. An unknown kind is an error, exit code 64, with a message listing the valid kinds.
  - The `--model` flag is repeatable (`multiple: true`). The CLI fetches `agents.list` before `task.create` to know the agent ids.
  - Plan table: add the columns `complexity`, `tier` and `model`. `model` shows a model known before runtime with its source (`task` pin, `preferredModel`, `modelByKind`); otherwise `auto (<tier>)` (§7). Agents without `modelTiers` show `—` for tier.
  - Activity lines:
    - `run <kind> <key> · <agent> · <model|default> (<source>)`
    - with a fallback: `· switched from <oldModel>`
    - for `run.model_changed`: `run <kind> <key> · model changed <from> → <to> (by agent)`
  - `orchestra agents`: one indented line per model: `<id>  <tier|->  <provider>  [cooldown until HH:MM]`.
  - MCP:
    - `orchestra_create_task` gains `models: z.record(z.enum([...RUN_KINDS,'all']), z.object({ agent: z.string().optional(), model: z.string() })).optional()`.
    - The formatters add complexity/tier/model to the plan text, model to running runs in the status text, and model lines to the agents text.

- [ ] **Step 1: Write failing tests**

- `parseModelFlag` cases: `plan=9router:cx/gpt-6-luna`; `implement=ds/deepseek-v4-flash` (no agent); `all=9router:ds/a:latest`; duplicate kind error; unknown kind error.
- Render snapshots for the plan table and the three activity line forms.
- MCP: `orchestra_create_task with models passes them to task.create`; `ambiguous model returns isError with the InvalidParams message`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run packages/core/src/cli packages/core/src/mcp`
Expected: FAIL.

- [ ] **Step 3: Implement as specified**

- [ ] **Step 4: Run the tests and confirm they pass**

Run: the same command.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/cli packages/core/src/mcp
git commit -m "MS.10: --model flag, model columns and activity lines in CLI; models in MCP tools"
```

---

### Task 11: End-to-end scenarios and documentation

**Files:**
- Create: `e2e/core/models.test.ts`, scenario fixtures under `e2e/fixtures/scenarios/models/` (follow the layout of the existing e2e scenario dirs), `docs/usage-9router.md`
- Modify: `docs/decisions.md`, `docs/handover-p2.md` (status note only)

**Interfaces:**
- Consumes: everything above. The mock agents are configured with `modelTiers` through the e2e config helper the existing suite uses.

- [ ] **Step 1: Write the e2e tests** (mock agents only)

1. `per-kind pins via orchestra run --model`: every run row has the pinned `model` and `modelSource 'task'`; the `run.started` payloads agree.
2. `one agent, two models`:
   - A single mock agent `nr` with `modelTiers` `{a/quality-model: quality, b/fast-model: fast}`.
   - The plan sets `complexity: low`, so implement runs on `b/fast-model`.
   - Review runs on `nr` with `a/quality-model` and is accepted.
   - The task completes with verify trusted. Run `orchestra trust` in the test setup, unlike `scripts/run-g1-real.mjs`.
3. `soft model rate-limited`: the first implement run ends with a 429 error. The next run uses another model with `fallbackFrom` set, and the subtask merges.
4. `pinned model unavailable`: `failModels` contains the pinned implement model, so the subtask is `blocked` with reason `model_unavailable`.
5. `allow_always never reaches the agent and no settings file is committed`: the scenario asks permission and the test answers `allow_always`. The mock logs the selected option, and it is the `allow_once` id. `git show --stat` of the subtask branch has no `.claude/` path.

- [ ] **Step 2: Run them and confirm they pass**

Run: `npx vitest run e2e/core/models.test.ts`
Expected: PASS (5 tests). If any fail, fix the owning task's code. Do not weaken the assertions.

- [ ] **Step 3: Write the docs**

- `docs/decisions.md`: one line each, with reasons:
  - the new config fields and opt-in auto suggestion;
  - the default tier patterns;
  - the provider prefixes;
  - the reviewer pair rule;
  - `allow_always`→`allow_once`;
  - the cooldown of 600 s and the switch budget of 3;
  - recording mid-run model switches.
- `docs/usage-9router.md`:
  - run `9router-acp --init` in a terminal first. Without a config, a non-interactive spawn exits with code 1 and the message `Run "9router-acp --init" in a terminal to configure.`; it does not hang;
  - run `npm run build` in the 9router-acp repo so that `dist/cli.js` exists;
  - startup behaviours from spec §6.2:
    - `GET /v1/models` on every spawn, falling back to the cached list;
    - a `defaultModel` missing from the list makes the whole agent unavailable;
    - the picker also reads `<cwd>/.claude/settings*.json`;
    - per-agent tuning through `agents.<id>.env` (never put `NINEROUTER_API_KEY` there);
  - spec §8 limits: background model, combos, shared server and key;
  - the user-config example from spec §3.1;
  - `--model` examples;
  - `orchestra agents` to see models and cooldowns;
  - the known limits from spec §8 (reported cost is unreliable for non-Anthropic models);
  - Orchestra never reads 9router's config or key.
- `docs/handover-p2.md`: a short "Model selection (MS.1–MS.11)" status entry with the commit range.

- [ ] **Step 4: Full gate**

Run: `pnpm typecheck && pnpm lint && pnpm test`
Expected: all pass. If `pnpm lint` fails only on `packages/vscode/.vscode-test/`, that is the known pre-existing issue: add `'**/.vscode-test/**'` to the ignores in `eslint.config.js` in this commit and mention it in the commit body.

- [ ] **Step 5: Commit**

```bash
git add e2e docs eslint.config.js
git commit -m "MS.11: e2e scenarios for model selection; decisions and 9router usage guide"
```

---

## After the plan: real 9router smoke check (manual, needs the user's go-ahead)

This is not a task for an implementer. Only with the user's explicit permission, and on `e2e/fixtures/sample-repo` with 9router running:
- `orchestra run "<small task>" --model plan=9router:<quality model>`, keeping `step` mode;
- inspect the run rows: model, modelSource, cooldowns;
- confirm that no `.claude/` file lands on any `orchestra/*` branch.
