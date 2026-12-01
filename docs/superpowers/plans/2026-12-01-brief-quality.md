# Vague Plan Brief Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Core detects vague subtask briefs in a planner's plan with fixed rules, asks the planner once to sharpen them, and otherwise saves the plan with warnings that the plan approval screen shows.

**Architecture:** A pure `findVagueBriefs` lives in `@orchestra/protocol` behind its own subpath (`@orchestra/protocol/brief`) so both core and the web-ui bundle use it. Core adds its result to `PlanSemantics.warnings.briefs` (so it lands in the `plan.proposed` payload like overlaps) and the `Planner` loops of `plan()` and `amend()` spend at most one attempt on a brief rewrite. `PlanApprovalScreen` computes the warnings client-side, as it already does for overlaps.

**Tech Stack:** TypeScript (Node 24 runs `.ts` directly), vitest 5, React 19 (`renderToString` tests), pnpm workspace.

**Spec:** `docs/superpowers/specs/2026-12-01-brief-quality-design.md`

## Global Constraints

- The brief check never fails a task and never blocks approve: it causes at most one rewrite and a warning.
- No planner attempts beyond `MAX_PLAN_ATTEMPTS` (3).
- No length thresholds for `description` or criteria; `ORCHESTRA_TASK.md` (`context-builder.ts`) is not changed.
- No LLM call in the check; phrases and anchors are exported constants.
- web-ui source may import only types from the `@orchestra/protocol` barrel (enforced by `packages/web-ui/test/protocol-imports.test.ts`); runtime values come from a subpath whose module imports no validators.
- Not in scope: MCP/CLI/chat display, config knobs, checking user-edited plans at approve time.
- Record decisions in `docs/decisions.md` as `- (BQ.n, 2026-12-01) …`, Vietnamese, like the existing entries.

## Review Focus

1. A criterion that merely contains a vague word inside another word ("Rejects **incorrectly** formatted input", "improperly") must not be flagged → Task 1 test `does not match vague phrases inside other words`.
2. A concrete criterion that also says "works correctly" must not be flagged → Task 1 test `accepts a vague phrase next to a concrete anchor`.
3. The rewrite fails (schema error / crash) and no attempts remain → the first vague plan is saved, task does not fail → Task 2 test `falls back to the vague plan when the rewrite never yields a valid plan`.
4. A `mode: auto` task with a vague plan gets the one rewrite before auto-approval → Task 2 test `sharpens a vague brief before auto-approving`.
5. Vague plan arrives on the last attempt → saved with warnings, no fourth run → Task 2 test `saves a vague plan from the last attempt without another run`.

---

### Task 1: `findVagueBriefs` in `@orchestra/protocol`

**Files:**
- Create: `packages/protocol/src/brief.ts`
- Create: `packages/protocol/src/brief.test.ts`
- Modify: `packages/protocol/src/index.ts` (add `export * from './brief.ts';`)
- Modify: `packages/protocol/package.json` (`exports` gets `"./brief": "./src/brief.ts"`)

**Interfaces:**
- Produces (all exported from `brief.ts`, so from both `@orchestra/protocol` and `@orchestra/protocol/brief`):
  - `type BriefWarningReason = 'empty_description' | 'no_paths' | 'vague_criterion'`
  - `type BriefWarning = { key: string; field: 'description' | 'paths' | 'acceptance'; reason: BriefWarningReason; text?: string }` (`text` only for `vague_criterion`: the criterion verbatim)
  - `const VAGUE_PHRASES: readonly string[]`
  - `function hasConcreteAnchor(text: string): boolean`
  - `function findVagueBriefs(plan: Pick<PlanV1, 'subtasks'>): BriefWarning[]`

- [ ] **Step 1: Write the failing tests** in `brief.test.ts` (helper `sub(over)` builds a `PlanSubtaskV1` with `key: 'S1'`, `title: 'T'`, `description: 'Add src/greeting.txt.'`, `paths: ['src/greeting.txt']`, `acceptance: ['src/greeting.txt exists']`, `dependsOn: []`):

```ts
it('finds nothing in a concrete plan', () => {
  expect(findVagueBriefs({ subtasks: [sub({}), sub({ key: 'S2', acceptance: ['library refactored'] })] })).toEqual([]);
});
it('flags an empty description, empty paths and each vague criterion in order', () => {
  expect(findVagueBriefs({ subtasks: [sub({ description: '  ', paths: [], acceptance: ['It works correctly', 'Hoạt động đúng như mong đợi', 'src/a.ts exists'] })] })).toEqual([
    { key: 'S1', field: 'description', reason: 'empty_description' },
    { key: 'S1', field: 'paths', reason: 'no_paths' },
    { key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'It works correctly' },
    { key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'Hoạt động đúng như mong đợi' },
  ]);
});
it('keeps subtask order', () => {
  const r = findVagueBriefs({ subtasks: [sub({ key: 'S2', paths: [] }), sub({ key: 'S1', paths: [] })] });
  expect(r.map((w) => w.key)).toEqual(['S2', 'S1']);
});
it('accepts a vague phrase next to a concrete anchor', () => {
  for (const c of ['`parseX()` returns null for empty input and works correctly', 'Returns 404 as expected',
    'src/a.ts compiles without errors', 'parseDate handles errors', 'user_id is correct', 'Shows "Saved" properly',
    'GreetingCard renders properly', 'format(x) works as expected'])
    expect(findVagueBriefs({ subtasks: [sub({ acceptance: [c] })] })).toEqual([]);
});
it('does not match vague phrases inside other words', () => {
  for (const c of ['Rejects incorrectly formatted input', 'Flags improperly nested tags'])
    expect(findVagueBriefs({ subtasks: [sub({ acceptance: [c] })] })).toEqual([]);
});
it('matches phrases case-insensitively', () => {
  expect(findVagueBriefs({ subtasks: [sub({ acceptance: ['Everything WORKS AS EXPECTED'] })] })).toHaveLength(1);
});
it('lists exactly the spec phrases', () => {
  expect([...VAGUE_PHRASES]).toEqual(['works correctly', 'works properly', 'works as expected', 'as expected',
    'properly', 'correctly', 'is correct', 'no errors', 'without errors', 'handles errors', 'is implemented',
    'is done', 'hoạt động đúng', 'chạy đúng', 'như mong đợi', 'không lỗi']);
});
it('imports nothing but types, so the web-ui bundle can load it', () => {
  const src = readFileSync(new URL('./brief.ts', import.meta.url), 'utf8');
  expect(src).not.toMatch(/^import\s+(?!type\b)/m);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run packages/protocol/src/brief.test.ts`
Expected: FAIL (cannot resolve `./brief.ts`).

- [ ] **Step 3: Implement `brief.ts`**

- `VAGUE_PHRASES` exactly as in the test above.
- Phrase match: NFC-normalise, then for each phrase a regex `(?<![\p{L}\p{N}_])<escaped phrase>(?![\p{L}\p{N}_])` with flags `iu` (word boundaries that also work for Vietnamese letters). Build the regexes once at module load.
- `hasConcreteAnchor(text)` is true when any of these match: a backtick or `"`/`“`/`”`; a digit; camelCase `/\b[a-z][a-z0-9]*[A-Z]\w*/`; PascalCase of two or more parts `/\b[A-Z][a-z0-9]+[A-Z]\w*/`; snake_case `/\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/`; a path separator `/[\\/]/`; a file name `/\w\.[A-Za-z]{1,5}\b/`; a call `/\w\(/`. (Single quotes are not anchors: they appear in "don't".)
- `findVagueBriefs`: per subtask in order: `description.trim() === ''` → `empty_description`; `paths.length === 0` → `no_paths`; each `acceptance` item matching any phrase and `!hasConcreteAnchor(item)` → `vague_criterion` with `text: item` (one warning per criterion).
- Only `import type { PlanV1 } from './types.ts'`.
- Add the barrel export and the `./brief` subpath.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm vitest run packages/protocol` — Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(brief): findVagueBriefs in protocol"
```

---

### Task 2: Planner asks once to sharpen a vague brief

**Files:**
- Modify: `packages/core/src/orchestrator/plan-validate.ts` (`PlanSemantics.warnings` gains `briefs`)
- Modify: `packages/core/src/orchestrator/plan-validate.test.ts`
- Modify: `packages/core/src/orchestrator/planner.ts` (loops in `plan()` ~L107 and `amend()` ~L187; `attempt`, `attemptAmend`; new `buildBriefCorrectionPrompt`)
- Modify: `packages/core/src/orchestrator/planner.test.ts` (existing payload assertion at ~L164 gains `briefs: []`; new tests)
- Modify: `docs/decisions.md`

**Interfaces:**
- Consumes: `findVagueBriefs`, `BriefWarning` from `@orchestra/protocol` (Task 1).
- Produces: `PlanSemantics['warnings'] = { overlaps: PlanOverlap[]; models: PlanModelWarning[]; briefs: BriefWarning[] }`; `export function buildBriefCorrectionPrompt(briefs: BriefWarning[]): string` in `planner.ts`.

- [ ] **Step 1: Write the failing tests**

`plan-validate.test.ts` (its `plan()` helper gives `paths: []` unless set):

```ts
describe('validatePlanSemantics brief warnings', () => {
  it('reports vague briefs of the cleaned plan', () => {
    expect(validatePlanSemantics(plan({ S1: { paths: ['a.ts'] } })).warnings.briefs).toEqual([]);
    expect(validatePlanSemantics(plan({ S1: [] })).warnings.briefs).toEqual([{ key: 'S1', field: 'paths', reason: 'no_paths' }]);
  });
});
```

`planner.test.ts`, inside `describe('Planner')`, with inline scenarios (`harness({ prompts: [...] })`; a plan prompt is `[{ result: <plan> }]`, a schema failure is `[{ result: { summary: 42 } }]`):

```ts
const brief = (acceptance: string[]) => ({ summary: 's', subtasks: [{ key: 'S1', title: 'Greeting',
  description: 'Add src/greeting.txt.', paths: ['src/greeting.txt'], acceptance, dependsOn: [] }] });
const VAGUE = brief(['It works correctly']);
const SHARP = brief(['src/greeting.txt contains "hello"']);
const VAGUE_BRIEFS = [{ key: 'S1', field: 'acceptance', reason: 'vague_criterion', text: 'It works correctly' }];
const BRIEF_HEADER = 'Your plan is valid, but some subtask briefs are too vague';
```

- `asks the planner once to sharpen a vague brief and keeps the sharpened plan`: prompts `[[{result: VAGUE}], [{result: SHARP}]]` → state `awaiting_plan_approval`; `runs(task.id)` has 2; prompt of run 2 contains `BRIEF_HEADER` and `S1 acceptance: "It works correctly"`, prompt of run 1 does not; saved `plans[0].body.subtasks[0].acceptance` equals SHARP's; `plan.proposed` payload `warnings.briefs` is `[]`.
- `saves a plan that stays vague after one rewrite, with the brief warnings`: prompts `[[VAGUE]]` (mock reuses the last list) → 2 runs (not 3); `warnings.briefs` equals `VAGUE_BRIEFS`.
- `falls back to the vague plan when the rewrite never yields a valid plan`: prompts `[VAGUE, bad, bad]` → 3 runs, state `awaiting_plan_approval`, saved acceptance `['It works correctly']`, `warnings.briefs` equals `VAGUE_BRIEFS`; prompt of run 3 contains `does not conform`.
- `saves a vague plan from the last attempt without another run`: prompts `[bad, bad, VAGUE]` → 3 runs, state `awaiting_plan_approval`, `warnings.briefs` equals `VAGUE_BRIEFS`.
- `sharpens a vague brief before auto-approving`: prompts `[VAGUE, SHARP]`, task `mode: 'auto'` → 2 runs, plan v1 `approved` with SHARP's acceptance.
- `amend asks once to sharpen a vague brief`: set up like the existing `creates amend worktree starting from integrationBranch when it exists` test (approved plan v1), then a planner whose scenario is `[VAGUE, SHARP]`; `planner.amend(task.id, 'feedback')` → 2 plan runs for the amend, approved v2 has SHARP's acceptance, second amend prompt contains `BRIEF_HEADER`.
- Update the existing `saves a valid plan, awaits approval and records overlap warnings` expectation: `warnings: { overlaps: [...], models: [], briefs: [] }`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run packages/core/src/orchestrator/plan-validate.test.ts packages/core/src/orchestrator/planner.test.ts`
Expected: the new tests and the updated payload test FAIL.

- [ ] **Step 3: Implement**

- `plan-validate.ts`: `warnings.briefs = findVagueBriefs(cleaned.plan)`; update the doc comment.
- `planner.ts`:
  - `attempt(...)` and `attemptAmend(...)` take `correction: string | undefined` (an already built prompt) instead of error lists; callers pass `buildCorrectionPrompt(errors, 'plan.v1')` after an answered failure, as today.
  - `buildBriefCorrectionPrompt(briefs)`: first line `BRIEF_HEADER` + `" for the agents that will implement them:"`; one line per warning `- <key> <field>: "<text>" (<reason>)` (omit `: "<text>"` when there is no `text`); then: each subtask goes to a separate agent that sees only the task, the plan and its own subtask; rewrite the listed fields with exact names, paths, values and messages (fill `paths`, give every criterion something checkable); keep everything else; end with the whole corrected plan in a ```json block conforming to `orchestra/plan.v1`, no changes to the repository.
  - Both loops: keep `briefRetried = false` and `fallback: Planned | undefined`. On an ok attempt: if `warnings.briefs.length > 0 && !briefRetried && round < MAX_PLAN_ATTEMPTS - 1` → `briefRetried = true`, `fallback = attempt`, next correction = `buildBriefCorrectionPrompt(attempt.warnings.briefs)`, `logger?.warn('plan brief vague', { taskId, round, briefs })`, and continue; otherwise `planned = attempt`. After the loop (before the existing cancelled/not-running check is used to return): `planned ??= fallback`.
- `docs/decisions.md`: one `(BQ.1, 2026-12-01)` entry on approach C and the fallback rule, one `(BQ.2, …)` on anchors (single quotes excluded, `\w\(` counts as a call) and the `./brief` subpath (CSP rule).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm vitest run packages/core` — Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core docs/decisions.md
git commit -m "feat(brief): planner sharpens vague briefs once, keeps warnings"
```

---

### Task 3: Plan approval screen shows brief warnings

**Files:**
- Modify: `packages/web-ui/src/screens/PlanApprovalScreen.tsx`
- Modify: `packages/web-ui/src/store/i18n.ts` (en ~L47, vi ~L261, next to `overlapWarning`)
- Modify: `packages/web-ui/src/testids.ts` (`planBriefWarnings: 'planBriefWarnings'`)
- Test: `packages/web-ui/test/screens.test.tsx`

**Interfaces:**
- Consumes: `findVagueBriefs`, `BriefWarning`, `BriefWarningReason` from `@orchestra/protocol/brief` (runtime import must use the subpath; types may come from either).

- [ ] **Step 1: Write the failing tests** next to test `3. PlanApprovalScreen detects file scope overlaps`:

```ts
it('PlanApprovalScreen shows vague brief warnings', () => {
  const plan = { summary: 's', subtasks: [{ key: 'S1', title: 'T', description: 'Add a.ts.', paths: [],
    acceptance: ['It works correctly'], dependsOn: [] }] };
  const html = renderToString(<PlanApprovalScreen task={sampleTask} plan={plan} version={1}
    onApprove={() => Promise.resolve()} onEdit={() => {}} t={t} />);
  expect(html).toContain(`data-testid="${TESTIDS.planBriefWarnings}"`);
  expect(html).toContain('Warning: Some subtask briefs look vague');
  expect(html).toContain('It works correctly');
  expect(html).toContain('no paths declared');
});
it('PlanApprovalScreen shows no brief warnings for a concrete plan', () => {
  const plan = { summary: 's', subtasks: [{ key: 'S1', title: 'T', description: 'Add a.ts.', paths: ['a.ts'],
    acceptance: ['a.ts exports `greet`'], dependsOn: [] }] };
  const html = renderToString(/* same screen */);
  expect(html).not.toContain(TESTIDS.planBriefWarnings);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run packages/web-ui/test/screens.test.tsx` — Expected: the two new tests FAIL.

- [ ] **Step 3: Implement**

- i18n keys (en / vi):
  - `briefWarning`: `'Warning: Some subtask briefs look vague'` / `'Cảnh báo: Một số brief của subtask có vẻ mơ hồ'`
  - `briefDesc`: `'Each subtask agent sees only its own subtask. Consider editing these before approving:'` / `'Agent làm mỗi subtask chỉ thấy subtask của nó. Nên sửa các mục sau trước khi duyệt:'`
  - `briefReasonEmptyDescription`: `'empty description'` / `'mô tả trống'`
  - `briefReasonNoPaths`: `'no paths declared'` / `'không khai báo paths'`
  - `briefReasonVagueCriterion`: `'vague criterion without concrete names, values or paths'` / `'tiêu chí mơ hồ, không có tên, giá trị hay đường dẫn cụ thể'`
- Map reasons to keys with a `satisfies Record<BriefWarningReason, keyof TranslationDict>` object, like `SOURCE_LABEL`.
- Block under the overlap block, same amber styling, `data-testid={TESTIDS.planBriefWarnings}`; one row per warning: `[S1] acceptance: "It works correctly"` (quoted text only when present) followed by the translated reason; long text wraps (`[overflow-wrap:anywhere]`).

- [ ] **Step 4: Verify everything**

Run, each must exit 0:
- `pnpm vitest run packages/web-ui`
- `pnpm typecheck`
- `pnpm lint`
- `pnpm test` (whole suite, including `e2e`: existing mock fixtures must stay green; if one is flagged as vague, make the fixture concrete, never loosen the rules)
- `pnpm build:web` (the bundle resolves `@orchestra/protocol/brief`)

- [ ] **Step 5: Commit**

```bash
git add packages/web-ui
git commit -m "feat(brief): plan approval screen shows vague brief warnings"
```
