# P1.R Hardening R3: Engine & Recovery Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Làm cứng Orchestrator Engine và cơ chế Recovery (I1→I8): phát sự kiện `run.ended` khi dọn run mồ côi; phục hồi toàn diện các subtask `in_review`/`approved` và lượt tích hợp dở dang; hủy run ngay khi cạn ngân sách (`budget_pause`); amend planner từ nhánh tích hợp và chống treo khi không có subtask mới; kiểm soát tiền điều kiện task controls (`skip`/`retry`/`reassign`); dọn worktree fail-closed và tự động rollback `merge` khi xung đột.

**Architecture:** Trong `packages/core/src/orchestrator/recovery.ts`, kết nối `EventPublisher` và gọi `engine.resumeTask(taskId)` để nhặt lại toàn bộ trạng thái dở dang. Trong `packages/core/src/orchestrator/engine.ts`, lắng nghe sự kiện `to === 'paused'` do vượt ngân sách để lập tức `cancelActiveRuns`, siết điều kiện trạng thái cho `skipSubtask`, `retrySubtask`, `reassignSubtask`, bọc `decideReview` trong `KeyedMutex` và rollback merge nếu thất bại. Trong `packages/core/src/orchestrator/planner.ts`, dựng worktree amend từ `task.integrationBranch`. Trong `packages/core/src/workspace/workspace-manager.ts`, làm cứng `cleanWorktreeToCommit` không nuốt lỗi stash và thêm `abortMerge`.

**Tech Stack:** TypeScript, Node.js stdlib (fs, path), Git, SQLite, Vitest.

**Spec:** `docs/spec.md` (§7 - Task Lifecycle, §8 - Integrator & Fixes, §13 - Merge & Error Handling), `docs/handover-p1b.md` (§2.2 I1→I8, §4 R3, §5).

## Global Constraints
- TypeScript strict mode, không thêm dependency mới.
- Giữ vững tương thích ngược của các giao diện công khai `Engine`, `TaskService`, `WorkspaceManager`, `Planner`.
- Mọi thay đổi đều được kiểm thử qua TDD (RED-GREEN-REFACTOR) và qua toàn bộ `pnpm test`.

## Review Focus
- Recovery chạy qua DB có run mồ côi: phải phát sự kiện `run.ended` qua EventPublisher để client cập nhật đúng.
- Recovery trên task đang `running` có subtask ở trạng thái `in_review` hoặc `approved`: subtask phải được tiếp tục review hoặc merge, không bị bỏ quên.
- Pause do cạn ngân sách (`budget_exceeded`): các run đang thực thi phải bị hủy (`cancelled`) ngay lập tức; pause thủ công thì không hủy run.
- Planner `amend`: worktree phải chứa các commit đã merge vào `integrationBranch`, không phải cây mã nguồn cũ ở `baseCommit`. Nếu amend không sinh thêm subtask mới, task không bị treo vĩnh viễn ở `running`.
- `cleanWorktreeToCommit`: nếu stash thất bại, hàm phải ném ngoại lệ dừng lại (fail-closed), không được chạy `reset --hard` làm mất dữ liệu.

---

### Task 1: Recovery Hardening & Comprehensive Task Resumption (I3, I4, I5)

**Files:**
- Modify: `packages/core/src/orchestrator/recovery.ts`
- Modify: `packages/core/src/orchestrator/engine.ts`
- Modify: `packages/core/src/rpc/serve.ts`
- Test: `packages/core/src/orchestrator/recovery.test.ts`

**Interfaces:**
- Updates:
  - `Engine`: thêm phương thức công khai `resumeTask(taskId: string): void` gọi nội bộ `this.resume(taskId)`.
  - `RecoveryOptions`: thêm `publisher?: EventPublisher` và `resumeTask?: (taskId: string) => Promise<void> | void`.
  - `recover()`:
    - Khi đánh dấu run mồ côi `failed(core_restart)`, phát sự kiện `run.ended` `{ state: 'failed', stopReason: 'core_restart' }` qua `publisher`.
    - Với các task `running`: gọi `resumeTask(taskId)` (hoặc fallback `tickTask(taskId)`) để nhặt lại subtasks `in_review`, `approved`, `changes_requested`, lượt tích hợp dở dang và `ready`.
  - `serve.ts`: truyền `publisher` và `resumeTask: (taskId) => engine.resumeTask(taskId)` vào `recover()`.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/orchestrator/recovery.test.ts`:
```typescript
it('publishes run.ended event when failing orphaned runs on recovery', async () => {
  const runId = fx.insertRun('implement');
  const events: CoreEvent[] = [];
  const bus = createEventBus();
  bus.on('*', (e) => events.push(e));
  const publisher = createEventPublisher(fx.store, bus);

  await recover({
    store: fx.store,
    workspace,
    repoPath: fx.repoPath,
    logger,
    publisher,
  });

  expect(events.some((e) => e.type === 'run.ended' && e.runId === runId)).toBe(true);
});

it('resumes running task using resumeTask callback to handle in_review and approved subtasks', async () => {
  let resumedTaskId: string | undefined;
  await recover({
    store: fx.store,
    workspace,
    repoPath: fx.repoPath,
    logger,
    resumeTask: (id) => {
      resumedTaskId = id;
    },
  });

  expect(resumedTaskId).toBe(fx.taskId);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/orchestrator/recovery.test.ts`
Expected: FAIL vì `recover()` chưa phát sự kiện `run.ended` và chưa gọi `resumeTask`.

- [ ] **Step 3: Implement recovery changes in `recovery.ts`, `engine.ts`, and `serve.ts`**

1. Trong `packages/core/src/orchestrator/engine.ts`:
   - Thêm phương thức công khai:
     ```typescript
     resumeTask(taskId: string): void {
       this.resume(taskId);
     }
     ```
2. Trong `packages/core/src/orchestrator/recovery.ts`:
   - Thêm `publisher?: EventPublisher` và `resumeTask?: (taskId: string) => Promise<void> | void` vào `RecoveryOptions`.
   - Trong vòng lặp `for (const r of allActiveRuns)`:
     ```typescript
     store.runs.update(r.id, { state: 'failed', stopReason: 'core_restart' });
     publisher?.transact((append) => {
       append({
         taskId: r.task_id,
         runId: r.id,
         type: 'run.ended',
         ts: Date.now(),
         payload: { state: 'failed', stopReason: 'core_restart' },
       });
     });
     ```
   - Trong bước 4 (Tasks in running):
     ```typescript
     const runningTasks = store.tasks.list({ state: 'running' });
     for (const task of runningTasks) {
       if (resumeTask) {
         await resumeTask(task.id);
       } else if (tickTask) {
         await tickTask(task.id);
       }
     }
     ```
3. Trong `packages/core/src/rpc/serve.ts`:
   - Truyền `publisher` và `resumeTask: (taskId) => engine.resumeTask(taskId)` vào lời gọi `recover()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/orchestrator/recovery.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/recovery.ts packages/core/src/orchestrator/engine.ts packages/core/src/rpc/serve.ts packages/core/src/orchestrator/recovery.test.ts
git commit -m "feat(core): publish run.ended events and resume running subtasks on recovery"
```

---

### Task 2: Task Controls, State Preconditions & Budget Pause Cancellation (I1, I7)

**Files:**
- Modify: `packages/core/src/orchestrator/engine.ts`
- Test: `packages/core/src/orchestrator/task-controls.test.ts`
- Test: `packages/core/src/policy/budget-tracker.test.ts`

**Interfaces:**
- Updates:
  - `Engine.skipSubtask`: từ chối nếu task cha ở trạng thái terminal (`completed`, `cancelled`, `failed`) hoặc subtask đang ở trạng thái `in_progress`, `in_review`, `merged`. Kích hoạt `tick` và `integrate` sau khi skip.
  - `Engine.retrySubtask`: từ chối nếu task cha ở trạng thái terminal.
  - `Engine.reassignSubtask`: từ chối nếu task cha ở trạng thái terminal.
  - `Engine.onStateChange`: khi `to === 'paused'`, kiểm tra nếu pause do ngân sách (`payload.metric` hoặc `reason` bắt đầu bằng `budget_exceeded`), lập tức hủy các run đang thực thi (`this.cancelActiveRuns(taskId)`).

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/orchestrator/task-controls.test.ts`:
```typescript
it('rejects skipSubtask if parent task is completed or cancelled', async () => {
  store.tasks.update(taskId, { state: 'completed' });
  await expect(engine.skipSubtask(subtaskId, 'skip')).rejects.toThrow(
    /cannot skip subtask of finished task/,
  );
});

it('rejects skipSubtask if subtask is currently in_progress or merged', async () => {
  store.subtasks.update(subtaskId, { state: 'in_progress' });
  await expect(engine.skipSubtask(subtaskId, 'skip')).rejects.toThrow(
    /cannot skip subtask in state in_progress/,
  );
});

it('cancels active runs on budget_exceeded pause but not on manual pause', async () => {
  const runId = fx.insertRun('implement');
  expect(store.runs.get(runId)?.state).toBe('running');

  // Manual pause: does not cancel active runs
  await taskService.transitionTask(taskId, 'paused', 'manual pause');
  expect(store.runs.get(runId)?.state).toBe('running');

  // Resume
  await taskService.transitionTask(taskId, 'running', 'resume');

  // Budget pause: cancels active runs immediately
  await taskService.transitionTask(taskId, 'paused', 'budget_exceeded: usd', { metric: 'usd' });
  await vi.waitFor(() => {
    expect(store.runs.get(runId)?.state).toBe('cancelled');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/orchestrator/task-controls.test.ts`
Expected: FAIL vì `skipSubtask` chưa kiểm tra trạng thái và budget pause chưa hủy run.

- [ ] **Step 3: Implement precondition checks and budget pause cancellation in `engine.ts`**

1. Trong `packages/core/src/orchestrator/engine.ts`:
   - Trong `skipSubtask`:
     ```typescript
     const task = this.store.tasks.get(subtask.taskId);
     if (!task || TERMINAL_TASK_STATES.includes(task.state)) {
       throw new OrchestraError(ErrorCodes.InvalidState, 'cannot skip subtask of finished task');
     }
     if (subtask.state === 'in_progress' || subtask.state === 'in_review' || subtask.state === 'merged') {
       throw new OrchestraError(ErrorCodes.InvalidState, `cannot skip subtask in state ${subtask.state}`);
     }
     await this.taskService.transitionSubtask(subtaskId, 'skipped', reason);
     this.tick(task.id);
     this.integrate(task.id);
     ```
   - Trong `retrySubtask` và `reassignSubtask`:
     ```typescript
     if (TERMINAL_TASK_STATES.includes(task.state)) {
       throw new OrchestraError(ErrorCodes.InvalidState, 'cannot modify subtask of finished task');
     }
     ```
   - Trong `onStateChange` (khi task đổi trạng thái):
     ```typescript
     if (to === 'paused') {
       if (payload && (payload['metric'] !== undefined || (typeof payload['reason'] === 'string' && payload['reason'].startsWith('budget_exceeded')))) {
         this.track(this.cancelActiveRuns(taskId));
       }
       return;
     }
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/orchestrator/task-controls.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/engine.ts packages/core/src/orchestrator/task-controls.test.ts
git commit -m "feat(core): enforce subtask control preconditions and cancel runs on budget exceeded"
```

---

### Task 3: Planner Amend on Integration Branch & Unmerged Hang Prevention (I2)

**Files:**
- Modify: `packages/core/src/orchestrator/planner.ts`
- Modify: `packages/core/src/orchestrator/engine.ts`
- Test: `packages/core/src/orchestrator/planner.test.ts`
- Test: `packages/core/src/orchestrator/engine.test.ts`

**Interfaces:**
- Updates:
  - `Planner.amend`:
    - Tạo worktree bắt đầu từ `task.integrationBranch` nếu nhánh tích hợp đã tồn tại trên workspace (`await this.options.workspace.branchExists(task.integrationBranch)`), ngược lại fallback về `task.baseCommit`.
  - `Engine.decideReview` (case `request_changes`):
    - Truyền `feedback` trong metadata payload của chuyển trạng thái task sang `running`.
    - Sau khi `planner.amend` hoàn tất, kiểm tra nếu mọi subtask đều đã ở trạng thái `merged` hoặc `skipped` (không có subtask mới nào được thêm vào), tự động kích hoạt `this.integrate(taskId)` để đưa task trở lại luồng review thay vì treo vĩnh viễn ở `running`.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/orchestrator/planner.test.ts`:
```typescript
it('creates amend worktree starting from integrationBranch when it exists', async () => {
  // Mock workspace has integrationBranch
  await workspace.git.run(['branch', 'orchestra/t1']);
  const createWorktreeSpy = vi.spyOn(workspace, 'createWorktree');

  await planner.amend('t1', 'please fix bugs');

  expect(createWorktreeSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      startPoint: 'orchestra/t1',
    }),
  );
});

it('triggers integrate after amend if no new subtasks were added', async () => {
  let integrated = false;
  const engineWithMockIntegrate = Object.assign(engine, {
    integrate: () => {
      integrated = true;
    },
  });

  await engine.decideReview({ taskId, decision: 'request_changes', feedback: 'no changes' });
  await vi.waitFor(() => expect(integrated).toBe(true));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/orchestrator/planner.test.ts`
Expected: FAIL vì planner amend đang dùng `task.baseCommit` và engine chưa tự động gọi integrate khi amend không thêm subtask mới.

- [ ] **Step 3: Implement amend improvements in `planner.ts` and `engine.ts`**

1. Trong `packages/core/src/orchestrator/planner.ts` (`amend()`):
   - Kiểm tra nhánh tích hợp:
     ```typescript
     const hasIntegration = await this.options.workspace.branchExists(task.integrationBranch);
     const startPoint = hasIntegration ? task.integrationBranch : task.baseCommit;
     const worktreeInput = {
       taskId,
       key: 'plan',
       branch: `${this.config().git?.branchPrefix ?? 'orchestra/'}${taskId}-plan`,
       startPoint,
     };
     ```
2. Trong `packages/core/src/orchestrator/engine.ts` (`decideReview()` case `request_changes`):
   - Lưu feedback vào payload:
     ```typescript
     await this.taskService.transitionTask(
       taskId,
       'running',
       `changes requested${feedback ? `: ${feedback}` : ''}`,
       { feedback },
     );
     this.track(
       this.planner
         .amend(taskId, feedback ?? '')
         .then(async () => {
           const currentDetail = this.taskService.getTask(taskId);
           const allDone = currentDetail.subtasks.every(
             (s) => s.state === 'merged' || s.state === 'skipped',
           );
           if (allDone) {
             this.integrate(taskId);
           }
         })
         .catch(async (error: unknown) => {
           this.logger.error('engine: plan amendment failed', { taskId, error: String(error) });
           await this.failTask(taskId, `plan_amend_failed: ${messageOf(error)}`);
         })
         .finally(() => this.tick(taskId)),
     );
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/orchestrator/planner.test.ts packages/core/src/orchestrator/engine.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/orchestrator/planner.ts packages/core/src/orchestrator/engine.ts packages/core/src/orchestrator/planner.test.ts packages/core/src/orchestrator/engine.test.ts
git commit -m "feat(core): start planner amend from integration branch and auto-integrate when no new subtasks"
```

---

### Task 4: Fail-closed Worktree Cleaning & Merge Rollback with Mutex (I6, I8)

**Files:**
- Modify: `packages/core/src/workspace/workspace-manager.ts`
- Modify: `packages/core/src/orchestrator/engine.ts`
- Test: `packages/core/src/workspace/workspace-manager.test.ts`
- Test: `packages/core/src/orchestrator/task-controls.test.ts`

**Interfaces:**
- Updates:
  - `WorkspaceManager.cleanWorktreeToCommit`:
    - Thêm tham số tùy chọn `branch?: string`.
    - Không nuốt lỗi khi stash: nếu `saveUncommitted` thất bại, ném ngoại lệ dừng lại (fail-closed).
    - Nếu có `branch`: chạy `git checkout -f <branch>` trước khi `reset --hard` và `clean -ffd`.
  - `WorkspaceManager`: thêm phương thức `abortMerge(): Promise<void>` chạy `git merge --abort`.
  - `Engine.decideReview`:
    - Bọc toàn bộ hàm trong `decideMutex.run(taskId, async () => { ... })`.
    - Trong case `merge`: bọc `mergeIntegrationBranch` trong try/catch, nếu lỗi thì gọi `await this.options.workspace.abortMerge()` trước khi ném lại lỗi.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/workspace/workspace-manager.test.ts`:
```typescript
it('fails cleanWorktreeToCommit if stash fails (fail-closed)', async () => {
  // Gây lỗi giả lập stash
  vi.spyOn(workspace, 'saveUncommitted').mockRejectedValueOnce(new Error('stash failed'));

  await expect(
    workspace.cleanWorktreeToCommit(worktree, 'HEAD', 'refs/orchestra/stash/x'),
  ).rejects.toThrow('stash failed');
});

it('aborts incomplete merge on abortMerge', async () => {
  await workspace.abortMerge();
  expect(await workspace.mainRepoUnchanged(baseline)).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workspace/workspace-manager.test.ts`
Expected: FAIL vì `cleanWorktreeToCommit` đang nuốt lỗi stash và `abortMerge` chưa được định nghĩa.

- [ ] **Step 3: Implement fail-closed cleaning, abortMerge and decideReview mutex**

1. Trong `packages/core/src/workspace/workspace-manager.ts`:
   - Thêm phương thức:
     ```typescript
     async abortMerge(): Promise<void> {
       await this.git.run(['merge', '--abort'], { allowFail: true });
     }
     ```
   - Cập nhật `cleanWorktreeToCommit`:
     ```typescript
     async cleanWorktreeToCommit(
       worktree: string,
       commit: string,
       stashRef?: string,
       branch?: string,
     ): Promise<void> {
       if (stashRef) {
         await this.saveUncommitted(worktree, stashRef, 'stash dirty worktree before retry/reassign');
       }
       if (branch) {
         await this.git.run(['checkout', '-f', branch], { cwd: worktree });
       }
       await this.git.run(['reset', '--hard', commit], { cwd: worktree });
       await this.git.run(['clean', '-ffd'], { cwd: worktree });
     }
     ```
2. Trong `packages/core/src/orchestrator/engine.ts`:
   - Khởi tạo `private readonly decideMutex = createKeyedMutex();`.
   - Trong `decideReview`:
     ```typescript
     return this.decideMutex.run(taskId, async () => {
       const task = this.store.tasks.get(taskId);
       if (!task) throw new OrchestraError(ErrorCodes.NotFound, `task ${taskId} not found`);
       if (task.state !== 'awaiting_user_review') {
         throw new OrchestraError(
           ErrorCodes.InvalidState,
           `task ${taskId} is ${task.state}, not awaiting_user_review`,
         );
       }
       switch (decision) {
         case 'merge': {
           const snapshot = await this.options.workspace.statusSnapshot();
           if (snapshot.status !== '') {
             throw new OrchestraError(
               ErrorCodes.InvalidState,
               'Main repository working tree is dirty; commit or stash changes before merging',
             );
           }
           const target = targetBranch ?? (await this.options.workspace.currentBranch());
           try {
             await this.options.workspace.mergeIntegrationBranch(
               task.integrationBranch,
               target,
               `[orchestra] merge task ${task.id}: ${task.title}`,
             );
           } catch (mergeErr) {
             await this.options.workspace.abortMerge();
             throw mergeErr;
           }
           await this.taskService.transitionTask(taskId, 'completed', `merged into ${target}`);
           break;
         }
         ...
       }
     });
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/workspace/workspace-manager.test.ts packages/core/src/orchestrator/task-controls.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workspace/workspace-manager.ts packages/core/src/orchestrator/engine.ts packages/core/src/workspace/workspace-manager.test.ts packages/core/src/orchestrator/task-controls.test.ts
git commit -m "feat(core): fail-closed worktree cleaning, merge abort on failure, and decideReview mutex"
```

---

## Self-Review Checklist
- [x] **Spec coverage:** I1 (budget pause hủy run), I2 (planner amend từ nhánh tích hợp & tự động integrate khi rỗng), I3 (recovery nhặt lại in_review/approved/integrating), I5 (phát sự kiện run.ended trên recovery), I6 (fail-closed worktree clean & checkout branch), I7 (preconditions cho task controls), I8 (abort merge rollback & mutex decideReview).
- [x] **Step scan:** Mỗi task có test thất bại, triển khai tối thiểu, xác nhận test xanh, và commit riêng biệt.
- [x] **Type consistency:** Các chữ ký hàm `cleanWorktreeToCommit`, `abortMerge`, `resumeTask` đều khớp giữa các file.
- [x] **Review Focus:** 5 ca kiểm thử rủi ro cao trong mục Review Focus đều được bao phủ bởi các test tương ứng.
- [x] **Proportion:** Kế hoạch tập trung, mạch lạc, trực tiếp vào mã nguồn cần sửa đổi.
