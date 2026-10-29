# P1.R Hardening R6: Important Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Đóng bốn nhóm Important còn lại trước G1: fail-closed permissions, lock race/`--port N` starting, deny-list bypass còn lại, và recovery I4/I5.

**Architecture:** `loadConfig`/`ConfigService` fail-closed phần `permissions` về `DEFAULT_CONFIG.permissions` khi schema permissions lỗi (không để broker TypeError / `defaultMode` lạ). `acquireCoreLock` luôn ghi `port: 0` tới khi bind xong và xác minh token sau `rename`. `extractLeafCommands` đệ quy sau mọi unwrap + tách `\n` + deny/`extract` `$(…)`/backtick + thêm wrapper. Recovery chỉ `killTree` khi PID khớp tiến trình orchestra-run, và đưa subtask qua `TaskService` (`blocked` khi clean fail).

**Tech Stack:** TypeScript, Node.js fs/process, Vitest, Git.

**Spec:** `docs/handover-p1r.md` §3.1–§3.3 Important + §4 bước 2; `docs/spec.md` §12 permissions, §13 trust/security; prior plans R1–R3.

## Global Constraints

- TypeScript strict; không thêm dependency.
- TDD bắt buộc; mỗi task commit riêng.
- Không đụng Minor trong §3 trừ khi bắt buộc bởi Important.
- `e2e/helpers/core-harness.ts` `defaultMode: 'ask'` đã sửa ở R5 (`0e98ee4`) — Task 1 chỉ xác nhận không regress, không sửa lại.

## Review Focus

- Config repo có `permissions.defaultMode: "allow"` (hoặc `denyCommands` sai kiểu) vẫn load được agents/roles mock; broker không TypeError; effective permissions = defaults.
- Hai tiến trình cùng thay lock stale: chỉ một thắng sau khi đọc lại token.
- `serve --port 4242` đang recovery: core thứ hai không chiếm lock vì port N chưa listen.
- `env X=1 sh -c "git push"` với deny `git push *` → deny (không `ask`).
- Recovery gặp PID sống nhưng cmdline không phải run orchestra → không kill; clean worktree lỗi → subtask `blocked` + có `subtask.state_changed`.

---

### Task 1: Fail-closed permissions config (§3.1.2)

**Files:**
- Modify: `packages/core/src/config/load.ts`
- Modify: `packages/core/src/config/load.test.ts` (hoặc `watch` test nếu logic nằm ở service)
- Test: `packages/core/src/config/load.test.ts`

**Interfaces:**
- Consumes: `validateConfig`, `DEFAULT_CONFIG.permissions`, `tightenPermissions`
- Produces: `loadConfig` — nếu validation errors chỉ (hoặc gồm) field dưới `/permissions`, thay `merged.permissions` bằng `structuredClone(DEFAULT_CONFIG.permissions)`, đẩy warning/error rõ ràng, **không** để permissions invalid vào `LoadedConfig.config`; agents/roles hợp lệ vẫn giữ. `ConfigService` giữ rule hiện tại: `errors.length > 0` → last-valid/DEFAULT toàn cục chỉ khi còn lỗi **ngoài** permissions đã được fail-closed (sau sanitize, errors permissions không còn → config mock vẫn dùng được).

- [ ] **Step 1: Write the failing test**

```typescript
it('fail-closes invalid permissions to DEFAULT_CONFIG.permissions and keeps repo agents', () => {
  // write repo config: mock-claude planner + permissions.defaultMode: 'allow' + denyCommands: 'git push' (string)
  const loaded = loadConfig(repo, { homeDir: home });
  expect(loaded.config.roles?.planner).toBe('mock-claude');
  expect(loaded.config.agents?.['mock-claude']).toBeDefined();
  expect(loaded.config.permissions).toEqual(DEFAULT_CONFIG.permissions);
  expect(loaded.errors.some((e) => /permissions/i.test(e))).toBe(true); // or warnings — pin one; prefer errors recorded then cleared from blocking set
});
```

Pin behavior: after sanitize, `ConfigService` with same fixture must report `get().config.roles.planner === 'mock-claude'` (not `claude`).

- [ ] **Step 2: Run test — expect FAIL**

Run: `npx vitest run packages/core/src/config/load.test.ts -t "fail-closes invalid permissions"`
Expected: FAIL (planner becomes default or permissions stay invalid).

- [ ] **Step 3: Implement sanitize in `load.ts`**

After `validateConfig(merged)`: nếu có lỗi path `/permissions`, gán `merged.permissions = structuredClone(DEFAULT_CONFIG.permissions)`, ghi errors/warnings, re-validate hoặc lọc bỏ errors permissions đã xử lý để `ConfigService` không wipe toàn bộ config chỉ vì permissions.

- [ ] **Step 4: Run test — expect PASS**

Run: `npx vitest run packages/core/src/config/load.test.ts -t "fail-closes invalid permissions"`
Expected: PASS. Also: `npx vitest run e2e/core/core.test.ts -t "10 G1"` still PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/config/load.ts packages/core/src/config/load.test.ts
git commit -m "fix(config): fail-closed invalid permissions to defaults"
```

---

### Task 2: Lock token verify + starting port (§3.2.1–2)

**Files:**
- Modify: `packages/core/src/rpc/lock.ts`
- Modify: `packages/core/src/rpc/serve.ts` (acquire luôn `port: 0`, `updateCoreLock({ port })` sau bind — đã gần đúng; siết acquire path `--port N`)
- Test: `packages/core/src/rpc/serve.test.ts` / lock tests hiện có

**Interfaces:**
- Consumes: `atomicWriteLock`, `readCoreLock`, `acquireCoreLock`, `updateCoreLock`
- Produces:
  - `acquireCoreLock`: tham số `port` **không** ghi vào lock lúc acquire — luôn ghi `port: 0` (starting). Caller `updateCoreLock` sau bind.
  - Sau `atomicWriteLock` / `rename`: `readCoreLock`; nếu `token` ≠ token mình → throw (thua race) / return failure rõ ràng.
  - Nhánh chờ `port === 0` giữ nguyên; probe `port > 0` không đổi.

- [ ] **Step 1: Write the failing tests**

```typescript
it('acquireCoreLock always writes port 0 even when requested port is N', async () => {
  await acquireCoreLock(repo, { port: 4242, token: 't1', pid: process.pid, coreVersion: '0', protocolVersion: 1 });
  expect(readCoreLock(repo)?.port).toBe(0);
});

it('loser of stale-lock rename exits when token mismatches after rename', async () => {
  // simulate: write lock with token A after "our" rename claimed B — expect throw / not proceed
});
```

- [ ] **Step 2: Run — expect FAIL**

Run: `npx vitest run packages/core/src/rpc --testNamePattern "acquireCoreLock always writes port 0|token mismatches"`
Expected: FAIL.

- [ ] **Step 3: Implement**

`acquireCoreLock`: `fullData.port = 0` luôn. Sau `atomicWriteLock`, verify token. `runServe` đã `updateCoreLock` sau listen — xác nhận không ghi port N trước bind.

- [ ] **Step 4: Run — expect PASS**

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/rpc/lock.ts packages/core/src/rpc/serve.ts packages/core/src/rpc/*.test.ts
git commit -m "fix(rpc): lock starts at port 0 and verifies token after rename"
```

---

### Task 3: Deny-list remaining bypasses (§3.1.1)

**Files:**
- Modify: `packages/core/src/policy/command-match.ts`
- Test: `packages/core/src/policy/command-match.test.ts` (hoặc permission-broker tests)

**Interfaces:**
- Consumes: `unwrapSubshell`, `splitShellOperators`, `extractLeafCommands`, `explain`
- Produces: `extractLeafCommands` —
  1. Tách cả `\n` / `\r` như operator.
  2. Sau `unwrapSubshell`, **luôn** đệ quy `extractLeafCommands` khi kết quả khác tokens gốc (kể cả `env X=1 sh -c "…"` nhiều token → unwrap ra string → recurse).
  3. Nếu line còn `$(` hoặc backtick → treat như shell syntax nguy hiểm: leaf đặc biệt khiến deny match hoặc `hasShellSyntax` + deny path (pin: `explain` với deny `git push *` trên `echo $(git push)` → `deny`).
  4. Thêm wrapper exe: `pwsh`/`powershell` (`-Command`/`-c`), `sudo`, `nohup`, `time`, `nice`, `xargs`, `exec`, `command` — unwrap giống `env`/`sh -c`.

- [ ] **Step 1: Write the failing tests**

```typescript
it.each([
  ['env X=1 sh -c "git push"', 'git push'],
  ['npm test\ngit push', 'git push'],
  ['echo $(git push)', 'git push'],
  ['bash -xc "git push"', 'git push'],
  ['sudo git push origin main', 'git push'],
])('denies bypass %#: %s', (cmd, _leaf) => {
  const d = explain(cmd, { defaultMode: 'ask', denyCommands: ['git push *'], allowCommands: [] });
  expect(d.decision).toBe('deny');
});
```

- [ ] **Step 2: Run — expect FAIL** (hiện `ask` / `needs_user`)

- [ ] **Step 3: Implement minimal unwrap/recurse/newline/$() changes in `command-match.ts`**

- [ ] **Step 4: Run — expect PASS** + existing command-match suite green

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/policy/command-match.ts packages/core/src/policy/*.test.ts
git commit -m "fix(policy): close nested env/sh, newline, and $() deny bypasses"
```

---

### Task 4: Recovery I4 process check + I5 TaskService/blocked (§3.3.1–2)

**Files:**
- Modify: `packages/core/src/orchestrator/recovery.ts`
- Modify: `packages/core/src/util/process-tree.ts` (helper cmdline/start check nếu chưa có)
- Modify: `packages/core/src/rpc/serve.ts` — truyền `TaskService`/`engine` API cần thiết
- Test: `packages/core/src/orchestrator/recovery.test.ts`

**Interfaces:**
- Consumes: `isAlive`, `killTree`, `TaskService` transitions, `cleanWorktreeToCommit`, `publisher`
- Produces:
  - `isOrchestraRunProcess(pid): boolean` (Windows + POSIX best-effort: cmdline chứa marker orchestra/mock/node main serve run id — pin exact heuristic in test with fake injector).
  - Recovery: chỉ `killTree` khi `isAlive && isOrchestraRunProcess`.
  - Subtask `in_progress` orphan: nếu clean OK → `TaskService` chuyển về `ready` (có event); nếu clean throw → `blocked` + reason + `subtask.state_changed` (không `store.subtasks.update` trực tiếp cho state).

- [ ] **Step 1: Write the failing tests**

```typescript
it('does not kill alive pid that is not an orchestra run process', async () => { /* spy killTree not called */ });
it('marks subtask blocked when cleanWorktreeToCommit fails', async () => { /* expect state blocked + event */ });
it('uses TaskService path so ready transition emits subtask.state_changed', async () => { /* events include state_changed */ });
```

- [ ] **Step 2: Run — expect FAIL**

- [ ] **Step 3: Implement recovery + process check**

- [ ] **Step 4: Run recovery tests + `pnpm --filter @orchestra/core test` subset PASS**

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/recovery.ts packages/core/src/orchestrator/recovery.test.ts packages/core/src/util/process-tree.ts packages/core/src/rpc/serve.ts
git commit -m "fix(recovery): verify process before kill; block on dirty worktree"
```

---

## Self-Review Checklist

- [x] **Spec coverage:** handover §4.2 items 1–4 mapped to Tasks 1–4; §3.5 harness defaultMode already done in R5.
- [x] **Step scan:** mỗi task RED→GREEN→commit; signatures rõ.
- [x] **Type consistency:** `LoadedConfig`, lock `port: 0`, recovery callbacks.
- [x] **Review Focus:** 5 failure modes có test owner.
- [x] **Proportion:** plan định hướng, không transcript toàn bộ body.
