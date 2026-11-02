# Minor Technical Debt Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clean up the 9 minor technical debt items identified in `docs/handover-p1r.md` across policy, RPC/lock, engine/recovery, and CLI.

**Architecture:** Surgical fixes directly addressing each item with corresponding unit test coverage:
1. Policy: remove dead `isAlwaysAllowed` recalculation in `permission-broker.ts`.
2. RPC & Lock: prune orphaned temporary lock files in `lock.ts`; validate `clientKind` in `server.ts`.
3. Engine & Recovery: enforce preconditions for `reassignSubtask`; guard `skipSubtask` against triggering tick/integrate when paused; accept clock and branchPrefix in `recovery.ts`.
4. CLI: check `signal.aborted` immediately following `promptLine` in `run.ts`; reject non-TTY step mode before `task.create`; increase `port: 0` startup wait in `connectOrSpawn`.

**Tech Stack:** TypeScript, Node.js 24+, Vitest.

**Spec:** `docs/spec.md`, `docs/conventions.md`, and `docs/handover-p1r.md` §3.

## Global Constraints

- Strict typing, ESM with `.ts` extensions, `pnpm typecheck && pnpm test && pnpm lint` must pass.
- Minimal surgical diffs, no unnecessary refactoring.
- TDD: Write failing tests or verify existing tests cover changes before implementation.

## Review Focus

1. `reassignSubtask`: calling reassign on `in_progress`, `in_review`, `merged`, or `skipped` subtasks must throw `OrchestraError` with `ErrorCodes.InvalidState`.
2. `skipSubtask` on paused task: must transition subtask to `skipped` without triggering `tick()` or `integrate()`.
3. `run.ts`: aborting prompt must cleanly return without executing default `plan.approve` or `review.decide`.
4. Non-TTY step mode: `orchestra run` without `--yes` or `--mode auto` in non-TTY must exit with code 2 before calling `task.create`.
5. `clientKind`: non-enum strings passed in `hello` must not be assigned to `conn.clientKind`.

---

### Task 1: Policy & RPC Lock Cleanups (§3.1.3, §3.2.3, §3.2.4)

**Files:**
- Modify: `packages/core/src/policy/permission-broker.ts`
- Modify: `packages/core/src/rpc/lock.ts`
- Modify: `packages/core/src/rpc/server.ts`
- Test: `packages/core/src/rpc/lock.test.ts`
- Test: `packages/core/src/rpc/server.test.ts`

- [ ] **Step 1: Write test for clientKind validation and tmp lock cleanup**
  - In `packages/core/src/rpc/server.test.ts`: test that passing `clientKind: 'invalid_kind'` in `hello` falls back to inferring kind from `clientName` rather than assigning the invalid string.
  - In `packages/core/src/rpc/lock.test.ts`: test that `cleanOrphanTmpLocks` removes stale `core.lock.tmp.*` files.

- [ ] **Step 2: Run tests to verify failures**
  Run: `npx vitest run packages/core/src/rpc/lock.test.ts packages/core/src/rpc/server.test.ts`

- [ ] **Step 3: Implement fixes**
  - In `permission-broker.ts`: remove dead `isAlwaysAllowed` calculation in `case 'terminal'`.
  - In `lock.ts`: implement `cleanOrphanTmpLocks(repoPath)` and invoke it in `acquireCoreLock` and `releaseCoreLock`.
  - In `server.ts`: validate `params['clientKind']` is `'cli' | 'ide' | 'probe'`.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/core/src/rpc/lock.test.ts packages/core/src/rpc/server.test.ts packages/core/src/policy/`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/core/src/policy/ packages/core/src/rpc/
  git commit -m "fix(core): remove dead broker branch, clean orphan tmp locks, and validate clientKind"
  ```

---

### Task 2: Engine & Recovery Preconditions & Clocks (§3.3.3, §3.3.4, §3.3.5)

**Files:**
- Modify: `packages/core/src/orchestrator/engine.ts`
- Modify: `packages/core/src/orchestrator/recovery.ts`
- Modify: `packages/core/src/rpc/serve.ts`
- Test: `packages/core/src/orchestrator/engine.test.ts`
- Test: `packages/core/src/orchestrator/recovery.test.ts`

- [ ] **Step 1: Write failing tests**
  - In `engine.test.ts` (or `task-controls.test.ts`):
    - `reassignSubtask` throws `InvalidState` if subtask is `in_progress`, `in_review`, `merged`, or `skipped`.
    - `skipSubtask` on a `paused` task transitions to `skipped` without invoking `tick()` or `integrate()`.
  - In `recovery.test.ts`:
    - Inject custom `clock` and `branchPrefix`, verifying `run.ended` uses clock timestamp and plan branches use prefix.

- [ ] **Step 2: Run tests to verify failure**
  Run: `npx vitest run packages/core/src/orchestrator/task-controls.test.ts packages/core/src/orchestrator/recovery.test.ts`

- [ ] **Step 3: Implement fixes**
  - In `engine.ts`:
    - In `reassignSubtask`: reject states `in_progress`, `in_review`, `merged`, `skipped` with `OrchestraError(ErrorCodes.InvalidState, ...)`.
    - In `skipSubtask`: check `if (task.state !== 'paused') { this.tick(task.id); this.integrate(task.id); }`.
  - In `recovery.ts`:
    - Accept `clock?: Clock` and `branchPrefix?: string` in `RecoveryOptions`.
    - Use `clock?.now() ?? Date.now()` for `run.ended`.
    - Use `${branchPrefix ?? 'orchestra/'}${task.id}-plan` for plan branch deletion.
  - In `serve.ts`: pass `branchPrefix: config.git?.branchPrefix` and `clock: systemClock` to `recover()`.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/core/src/orchestrator/`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/core/src/orchestrator/ packages/core/src/rpc/serve.ts
  git commit -m "fix(engine,recovery): enforce reassign preconditions, respect paused in skip, and use injected clock and prefix in recovery"
  ```

---

### Task 3: CLI Prompt Abort, Non-TTY Pre-check & Port 0 Wait (§3.4.1, §3.4.2, §3.4.3)

**Files:**
- Modify: `packages/core/src/cli/run.ts`
- Modify: `packages/core/src/rpc/client.ts`
- Test: `packages/core/src/cli/run.test.ts`
- Test: `packages/core/src/rpc/client.test.ts`

- [ ] **Step 1: Write failing tests**
  - In `run.test.ts`:
    - Non-TTY without `--yes` or `--mode auto` immediately exits code 2 with descriptive error before creating task.
    - Aborted prompt in `approvePlanFlow` and `decideReviewFlow` returns immediately without calling `plan.approve` or `review.decide`.
  - In `client.test.ts`:
    - `connectOrSpawn` waits longer than 3s when lock has `port: 0` and PID is alive.

- [ ] **Step 2: Run tests to verify failure**
  Run: `npx vitest run packages/core/src/cli/run.test.ts packages/core/src/rpc/client.test.ts`

- [ ] **Step 3: Implement fixes**
  - In `run.ts`:
    - Check `!io.stdin.isTTY && !args.yes && args.mode !== 'auto'` before `task.create` and exit with code 2.
    - Check `if (signal?.aborted) return;` immediately after `promptLine` in `approvePlanFlow` and `decideReviewFlow`.
  - In `client.ts`:
    - In `connectOrSpawn`, poll starting lock (`port: 0`) up to `Math.min(timeoutMs, 10_000)` ms.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/core/src/cli/ packages/core/src/rpc/client.test.ts`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/core/src/cli/ packages/core/src/rpc/client.ts
  git commit -m "fix(cli): guard aborted prompts, fail fast non-TTY step mode, and extend startup lock wait"
  ```

---

### Task 4: Documentation & Verification

**Files:**
- Modify: `docs/handover-p1r.md`

- [ ] **Step 1: Update `docs/handover-p1r.md`**
  Record all 9 Minor technical debts as resolved with commit hashes.

- [ ] **Step 2: Full verification**
  Run: `pnpm typecheck && pnpm lint && pnpm test`

- [ ] **Step 3: Commit**
  ```bash
  git add docs/handover-p1r.md
  git commit -m "docs: record completion of minor technical debt cleanup in handover"
  ```
