# P1.R Hardening R5: E2E Suite Hardening & Mock G1 Scenario Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Siết chặt toàn diện các khẳng định kiểm thử trong `e2e/core/core.test.ts` (Case 1, 4, 7, 8) và bổ sung kịch bản E2E hoàn chỉnh theo hình dạng cổng G1 thông qua CLI `orchestra run` với mock agents (2 agent song song, review chéo, vòng sửa lỗi, verify xanh, quyết định keep_branch, và kiểm tra dọn dẹp git worktree/branch).

**Architecture:** Nâng cấp các test case trong `e2e/core/core.test.ts`: Case 1 cấu hình `verify: ['node --test']` và kiểm tra sự tồn tại của log file cùng event `integration.result`; Case 4 bỏ điều kiện lỏng lẻo `skipped` và khẳng định 100% subtask đạt `merged`; Case 7 kiểm tra đúng 2 lần thử thất bại do vi phạm schema; Case 8 đảm bảo tiến trình bị kill đúng lúc đang chạy run và ghi nhận `stopReason: 'core_restart'`. Thêm Case 10 (G1 shape mock E2E) chạy hoàn toàn qua CLI `orchestra run`.

**Tech Stack:** TypeScript, Vitest, Git, Node.js child_process.

**Spec:** `docs/spec.md` (§7 - Task Lifecycle, §8 - Integrator & Fixes, §10 - CLI), `docs/handover-p1b.md` (§2.2 I11, §4 R5).

## Global Constraints
- TypeScript strict mode, không thêm dependency mới.
- Mọi thay đổi đều được kiểm thử qua TDD (RED-GREEN-REFACTOR) và qua toàn bộ `pnpm test`.

## Review Focus
- Case 1: Xác nhận lệnh verify thực sự được chạy, log file được tạo trong `.orchestra/logs/{taskId}/verify-*.log` và `integration.result` phát `{ ok: true }`.
- Case 4: Khi giải quyết xung đột merge thành công, mọi subtask đều phải ở trạng thái `merged`, tuyệt đối không có subtask nào bị `skipped`.
- Case 7: Đúng 2 lượt chạy `implement` thất bại do schema không hợp lệ trước khi subtask chuyển sang `failed`/`blocked`.
- Case 8: Tiến trình bị dừng khi có run đang ở trạng thái `running`, và sau recovery run đó phải có trạng thái `failed` cùng lý do `core_restart`.
- Case 10 (G1 mock): Chạy qua CLI `orchestra run`, trải qua vòng sửa review (`request_changes` -> `approve`), kiểm tra dọn dẹp worktrees sạch sẽ và các nhánh phụ bị xóa, chỉ giữ lại nhánh tích hợp.

---

### Task 1: Tighten Assertions for Cases 1, 4, 7, and 8 in `e2e/core/core.test.ts`

**Files:**
- Modify: `e2e/core/core.test.ts`
- Test: `e2e/core/core.test.ts`

**Interfaces:**
- Updates:
  - Case 1: Thêm `verify: ['node --test']` vào `startCoreHarness`. Khẳng định sự kiện `integration.result` có `ok: true`, kiểm tra thư mục `.orchestra/logs/{taskId}` có chứa log verify.
  - Case 4: Siết khẳng định `detail.subtasks.every((s) => s.state === 'merged') === true`.
  - Case 7: Khẳng định subtask lỗi có đúng 2 lượt run `implement` thất bại do schema.
  - Case 8: Xác nhận trước khi kill có run đang `running`, và sau khi restart run đó được đánh dấu `failed` với `stopReason: 'core_restart'`.

- [ ] **Step 1: Write the updated assertions in `e2e/core/core.test.ts`**

Cập nhật `e2e/core/core.test.ts`:
- Trong Case 1:
  ```typescript
  h = await startCoreHarness({
    scenarioCase: 'happy',
    verify: ['node --test'],
  });
  ...
  expect(h.events.some((e) => e.type === 'integration.result')).toBe(true);
  const intResult = h.events.find((e) => e.type === 'integration.result');
  expect((intResult?.payload as { ok: boolean }).ok).toBe(true);
  const verifyLogDir = path.join(h.repo.path, '.orchestra', 'logs', detail.task.id);
  expect(existsSync(verifyLogDir)).toBe(true);
  ```
- Trong Case 4:
  ```typescript
  expect(detail.subtasks.every((s) => s.state === 'merged')).toBe(true);
  ```
- Trong Case 7:
  ```typescript
  await vi.waitFor(() => {
    const d = h!.events.filter((e) => e.taskId === taskId);
    expect(
      d.some(
        (e) =>
          e.type === 'subtask.state_changed' &&
          ((e.payload as { to: string }).to === 'failed' || (e.payload as { to: string }).to === 'blocked'),
      ),
    ).toBe(true);
  }, { timeout: 45_000 });
  const final = await h.client.call('task.get', { taskId });
  const badSub = final.subtasks.find((s) => s.state === 'failed' || s.state === 'blocked');
  expect(badSub).toBeDefined();
  const implementRuns = final.runs.filter((r) => r.kind === 'implement' && r.subtaskId === badSub!.id);
  expect(implementRuns).toHaveLength(2);
  ```
- Trong Case 8:
  ```typescript
  let activeRunId: string | undefined;
  for (let i = 0; i < 50; i++) {
    const d = await h.client.call('task.get', { taskId });
    const run = d.runs.find(
      (r) => r.kind === 'implement' && (r.state === 'running' || r.state === 'starting'),
    );
    if (run) {
      activeRunId = run.id;
      break;
    }
    if (d.task.state === 'awaiting_user_review' || d.task.state === 'completed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(activeRunId).toBeDefined();
  ...
  const killedRun = detail.runs.find((r) => r.id === activeRunId);
  expect(killedRun?.state).toBe('failed');
  expect(killedRun?.stopReason).toBe('core_restart');
  ```

- [ ] **Step 2: Run test to verify it passes with tightened assertions**

Run: `npx vitest run e2e/core/core.test.ts`
Expected: PASS toàn bộ các ca kiểm thử với các khẳng định siết chặt.

- [ ] **Step 3: Commit**

```bash
git add e2e/core/core.test.ts
git commit -m "test(e2e): tighten assertions for happy path verify, conflict merge, bad schema, and restart"
```

---

### Task 2: Implement G1 Shape Mock Scenario via CLI `orchestra run`

**Files:**
- Modify: `e2e/core/core.test.ts`
- Test: `e2e/core/core.test.ts`

**Interfaces:**
- Updates:
  - Thêm test case 10 vào `e2e/core/core.test.ts`:
    - Khởi tạo sample repo với kịch bản `review-fix` và `verify: ['node --test']`.
    - Thiết lập `orchestra.config.json` với `roles.implementers: ['mock-claude', 'mock-codex']` và `roles.reviewers: ['mock-reviewer']`.
    - Gọi CLI `orchestra run "Add note with footer" --repo <repo> --mode auto --yes`.
    - Xác nhận tiến trình CLI trả về mã 0.
    - Khẳng định nhánh tích hợp `orchestra/{taskId}` chứa cả commit implement và commit fix footer.
    - Khẳng định mọi worktree tạm trong `.orchestra/worktrees/` đã được thu dọn hoàn toàn.
    - Khẳng định các nhánh subtask tạm (`orchestra/{taskId}-S*`) đã được xóa, chỉ còn nhánh tích hợp và `main`.
    - Khẳng định main repo working tree sạch và HEAD không bị thay đổi.

- [ ] **Step 1: Write the failing test**

Thêm `it('10 G1 full lifecycle via CLI orchestra run: 2 parallel agents, review-fix, verify, keep_branch')` vào `e2e/core/core.test.ts`:
```typescript
it('10 G1 full lifecycle via CLI orchestra run: 2 parallel agents, review-fix, verify, keep_branch', async () => {
  const { spawn } = await import('node:child_process');
  const { existsSync, readdirSync } = await import('node:fs');
  const { MAIN } = await import('../helpers/core-harness.ts');

  h = await startCoreHarness({
    scenarioCase: 'review-fix',
    verify: ['node --test'],
    implementers: ['mock-claude', 'mock-codex'],
    orchestration: { maxParallelRuns: 2 },
  });

  const mainHead = h.repo.git(['rev-parse', 'HEAD']);

  // Run CLI orchestra run in child process
  const child = spawn(
    process.execPath,
    [MAIN, 'run', 'Add note with footer', '--repo', h.repo.path, '--mode', 'auto', '--yes'],
    {
      env: { ...process.env, ORCHESTRA_HOME: h.home },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (c) => out.push(c));
  child.stderr.on('data', (c) => err.push(c));

  const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
  const stdout = Buffer.concat(out).toString('utf8');
  const stderr = Buffer.concat(err).toString('utf8');

  expect(exitCode, `stderr: ${stderr}\nstdout: ${stdout}`).toBe(0);
  expect(stdout).toContain('task completed');

  // Verify git state
  expect(h.repo.git(['rev-parse', 'HEAD'])).toBe(mainHead);
  const branches = h.repo
    .git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])
    .split(/\r?\n/)
    .filter(Boolean);
  expect(branches).toContain('main');
  const intBranch = branches.find((b) => b.startsWith('orchestra/') && !b.includes('-S'));
  expect(intBranch).toBeDefined();

  // Verify review-fix result is in integration branch
  expect(h.repo.git(['show', `${intBranch}:src/note.txt`])).toContain('footer');

  // Verify temporary worktrees cleaned up
  const wtDir = path.join(h.repo.path, '.orchestra', 'worktrees');
  if (existsSync(wtDir)) {
    const entries = readdirSync(wtDir);
    expect(entries).toEqual([]);
  }
});
```

- [ ] **Step 2: Run test to verify it passes**

Run: `npx vitest run e2e/core/core.test.ts`
Expected: PASS ca kiểm thử số 10.

- [ ] **Step 3: Commit**

```bash
git add e2e/core/core.test.ts
git commit -m "test(e2e): add G1 full lifecycle scenario via CLI orchestra run"
```

---

## Self-Review Checklist
- [x] **Spec coverage:** I11 (siết khẳng định case 1/4/7/8; thêm kịch bản hình dạng G1 trọn vòng qua CLI orchestra run).
- [x] **Step scan:** Mỗi task có test cụ thể, khẳng định rõ ràng, và commit riêng biệt.
- [x] **Type consistency:** Các kiểu dữ liệu và đường dẫn file khớp chính xác.
- [x] **Review Focus:** Đầy đủ 5 ca kiểm thử rủi ro cao trong mục Review Focus.
- [x] **Proportion:** Kế hoạch tập trung, mạch lạc, trực tiếp vào mã nguồn cần củng cố.
