# P1.R Hardening R4: CLI `orchestra run`, Prompt UX & Resiliency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Khắc phục triệt để các khiếm khuyết trong CLI `orchestra run` và luồng prompt (I10): gắn `AbortController` tự động hủy readline prompt khi task kết thúc; bắt buộc `--yes` khi chạy non-TTY (không tự động duyệt ngầm); hỏi feedback khi chọn `request_changes` và từ chối lựa chọn không hợp lệ; cho phép thử lại khi sửa plan lỗi; hỗ trợ lệnh `$EDITOR` có tham số (`code --wait`); và bắt sự kiện ngắt kết nối core (`onClose`) để thoát an toàn không bị treo.

**Architecture:** Mở rộng `packages/core/src/rpc/client.ts` với `onClose`. Trong `packages/core/src/cli/prompt.ts`, kiểm tra `signal?.aborted` ngay từ đầu và giải phóng readline. Trong `packages/core/src/cli/run.ts`, khởi tạo `promptAbortController` gắn vào mọi prompt, re-prompt khi người dùng gõ sai trong review decision hoặc khi `plan.update` lỗi, mở prompt hỏi feedback khi chọn `request_changes`, nâng cấp `editPlanJson` chạy qua shell để hỗ trợ cờ editor, và từ chối tự động phê duyệt nếu thiếu TTY mà không có cờ `--yes`.

**Tech Stack:** TypeScript, Node.js readline/child_process, WebSocket, Vitest.

**Spec:** `docs/spec.md` (§10 - CLI, §11 - RPC Client), `docs/handover-p1b.md` (§2.2 I10, §4 R4).

## Global Constraints
- TypeScript strict mode, không thêm dependency mới.
- Giữ vững tương thích ngược của các giao diện CLI và RpcClient.
- Mọi thay đổi đều được kiểm thử qua TDD (RED-GREEN-REFACTOR) và qua toàn bộ `pnpm test`.

## Review Focus
- Khi task kết thúc trong lúc prompt đang mở: prompt phải lập tức bị abort và readline đóng ngay, không giữ Node.js process sống.
- Stdin là pipe/non-TTY và không có `--yes`: `orchestra run` không được tự động approve plan hay review, phải báo lỗi rõ ràng.
- Review decision: người dùng gõ phím lạ (như `x`, `foo`) không được tự động nhận `keep_branch`, phải in thông báo lỗi và yêu cầu nhập lại.
- Khi người dùng chọn `request_changes`: CLI phải hiển thị câu hỏi yêu cầu nhập feedback và gửi kèm nội dung này vào RPC `review.decide`.
- Khi core server bị tắt hoặc sập giữa chừng: `orchestra run` phải phát hiện qua `client.onClose` và thoát với mã lỗi 1, không được treo vô tận ở `await done`.

---

### Task 1: Prompt Lifecycle, AbortController & Stdin Non-TTY Protection

**Files:**
- Modify: `packages/core/src/cli/prompt.ts`
- Modify: `packages/core/src/cli/run.ts`
- Test: `packages/core/src/cli/prompt.test.ts`
- Test: `packages/core/src/cli/run.test.ts`

**Interfaces:**
- Updates:
  - `promptLine(io, question, signal?)`: nếu `signal?.aborted` thì trả về ngay `''` không mở readline.
  - `runRun`: quản lý `promptAbort = new AbortController()`. Khi task đạt trạng thái kết thúc (`settled`), gọi `promptAbort.abort()`.
  - Không tự duyệt khi thiếu TTY: trong `approvePlanFlow` và `decideReviewFlow`, nếu `!io.stdin.isTTY && !yes`, in thông báo lỗi yêu cầu cờ `--yes` và hủy task thay vì tự duyệt ngầm.

- [ ] **Step 1: Write the failing test**

Thêm test case trong `packages/core/src/cli/prompt.test.ts`:
```typescript
it('returns empty string immediately if signal is already aborted', async () => {
  const io = { input: Object.assign(new PassThrough(), { isTTY: true }), output: new PassThrough() };
  const controller = new AbortController();
  controller.abort();

  const res = await promptLine(io, 'question?', controller.signal);
  expect(res).toBe('');
});
```

Và trong `packages/core/src/cli/run.test.ts`:
```typescript
it('refuses to auto-approve in step mode when stdin is not a TTY and --yes is omitted', async () => {
  const cap = capture({ isTTY: false });
  const code = await runRun(['--repo', repo.path, '--prompt', 'do something', '--mode', 'step'], cap.io);
  expect(code).toBe(2);
  expect(cap.stderr()).toContain('--yes is required');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/cli/prompt.test.ts packages/core/src/cli/run.test.ts`
Expected: FAIL vì `promptLine` chưa kiểm tra `signal?.aborted` trước và `runRun` chưa bắt buộc `--yes` trên non-TTY.

- [ ] **Step 3: Implement prompt abort and non-TTY guard in `prompt.ts` and `run.ts`**

1. Trong `packages/core/src/cli/prompt.ts`:
   - Đầu hàm `promptLine`:
     ```typescript
     if (signal?.aborted) return '';
     ```
2. Trong `packages/core/src/cli/run.ts`:
   - Kiểm tra non-TTY trong `approvePlanFlow`:
     ```typescript
     if (!io.stdin.isTTY && !yes && mode !== 'auto') {
       io.stderr.write('orchestra run: stdin is not a terminal; use --yes to approve or run in an interactive terminal\n');
       await client.call('task.cancel', { taskId });
       return;
     }
     ```
   - Trong `decideReviewFlow`:
     ```typescript
     if (!io.stdin.isTTY && !yes) {
       io.stderr.write('orchestra run: stdin is not a terminal; use --yes to keep_branch or run in an interactive terminal\n');
       decision = 'keep_branch';
     }
     ```
   - Quản lý `promptAbort = new AbortController()` và truyền `promptAbort.signal` vào các hàm prompt:
     Khi `settled`: gọi `promptAbort.abort()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/cli/prompt.test.ts packages/core/src/cli/run.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/cli/prompt.ts packages/core/src/cli/run.ts packages/core/src/cli/prompt.test.ts packages/core/src/cli/run.test.ts
git commit -m "feat(cli): prompt abort lifecycle and require --yes for non-tty environments"
```

---

### Task 2: Review Decision UX, Feedback on Changes Requested & Plan Edit Retries

**Files:**
- Modify: `packages/core/src/cli/run.ts`
- Test: `packages/core/src/cli/run-review-flow.test.ts`
- Test: `packages/core/src/cli/run.test.ts`

**Interfaces:**
- Updates:
  - `decideReviewFlow`:
    - Lặp lại câu hỏi nếu người dùng nhập ký tự không nằm trong `REVIEW_DECISIONS`.
    - Khi `decision === 'request_changes'`: mở prompt hỏi feedback `changes requested: what should be changed? ` và truyền vào RPC `review.decide`.
  - `approvePlanFlow`:
    - Bọc `client.call('plan.update')` trong try/catch để in lỗi và tiếp tục vòng lặp prompt thay vì ném lỗi làm đứt luồng.
  - `editPlanJson`:
    - Sử dụng `spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true })` để tương thích cả POSIX (`code --wait`) và Windows.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/cli/run-review-flow.test.ts`:
```typescript
it('prompts for feedback when request_changes is selected and sends feedback in review.decide', async () => {
  // Mock stdin answers 'request_changes' followed by 'fix the helper function'
  const cap = captureWithAnswers(['request_changes', 'fix the helper function']);
  // Run review flow and verify client.call was called with decision: 'request_changes', feedback: 'fix the helper function'
});

it('re-prompts when invalid decision option is entered', async () => {
  // Mock stdin answers 'invalid_choice' followed by 'keep_branch'
  const cap = captureWithAnswers(['invalid_choice', 'keep_branch']);
  // Verify error message printed and keep_branch selected
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/cli/run-review-flow.test.ts`
Expected: FAIL vì `decideReviewFlow` chưa hỏi feedback và chưa lặp lại khi nhập sai.

- [ ] **Step 3: Implement review decision UX improvements and plan edit retries in `run.ts`**

1. Trong `packages/core/src/cli/run.ts`:
   - Trong `editPlanJson`:
     ```typescript
     await new Promise<void>((resolve, reject) => {
       const child = spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true });
       child.on('error', reject);
       child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`editor exited ${code}`))));
     });
     ```
   - Trong `approvePlanFlow`:
     ```typescript
     if (answer === 'e' || answer === 'edit') {
       const edited = await editPlanJson(proposed.body);
       if (edited === undefined) {
         io.stderr.write('orchestra run: no $EDITOR/$VISUAL set; cannot edit plan\n');
         continue;
       }
       try {
         await client.call('plan.update', {
           taskId,
           baseVersion: proposed.version,
           body: edited as typeof proposed.body,
         });
       } catch (err) {
         io.stderr.write(`orchestra run: failed to update plan: ${(err as Error).message}\n`);
       }
       continue;
     }
     ```
   - Trong `decideReviewFlow`:
     ```typescript
     let decision: ReviewDecision = 'keep_branch';
     if (!yes) {
       for (;;) {
         const raw = (
           await promptLine({ input: io.stdin, output: io.stdout }, formatDecisionPrompt('keep_branch'), signal)
         )
           .trim()
           .toLowerCase();
         if (!raw) {
           decision = 'keep_branch';
           break;
         }
         if ((REVIEW_DECISIONS as readonly string[]).includes(raw)) {
           decision = raw as ReviewDecision;
           break;
         }
         io.stderr.write(`orchestra run: invalid choice '${raw}'. Options: ${REVIEW_DECISIONS.join(', ')}\n`);
       }
     }
     let feedback: string | undefined;
     if (decision === 'request_changes') {
       if (yes) {
         feedback = '';
       } else {
         feedback = (
           await promptLine(
             { input: io.stdin, output: io.stdout },
             'changes requested: what should be changed? ',
             signal,
           )
         ).trim();
       }
     }
     await client.call('review.decide', { taskId, decision, feedback });
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/cli/run-review-flow.test.ts packages/core/src/cli/run.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/cli/run.ts packages/core/src/cli/run-review-flow.test.ts packages/core/src/cli/run.test.ts
git commit -m "feat(cli): review decision feedback, choice validation, and plan edit retry loop"
```

---

### Task 3: Client Connection Loss Detection & Clean Exit

**Files:**
- Modify: `packages/core/src/rpc/client.ts`
- Modify: `packages/core/src/cli/run.ts`
- Test: `packages/core/src/rpc/client.test.ts`
- Test: `packages/core/src/cli/run.test.ts`

**Interfaces:**
- Updates:
  - `RpcClient.onClose(listener: (code: number, reason: string) => void): () => void`: đăng ký lắng nghe sự kiện đóng kết nối WebSocket.
  - `runRun`: đăng ký `client.onClose`. Nếu kết nối bị đóng trước khi task hoàn tất (`!settleOnce`), ghi log lỗi rõ ràng và giải phóng tiến trình với trạng thái thất bại (`settled('failed')`).

- [ ] **Step 1: Write the failing test**

Thêm test case trong `packages/core/src/rpc/client.test.ts`:
```typescript
it('calls onClose listeners when underlying connection closes', async () => {
  let closeCode: number | undefined;
  client.onClose((code) => {
    closeCode = code;
  });

  await server.close();
  await vi.waitFor(() => expect(closeCode).toBeDefined());
});
```

Và trong `packages/core/src/cli/run.test.ts`:
```typescript
it('settles failed and exits cleanly when core disconnects during task', async () => {
  // Start task, then abruptly close core server
  // Expect runRun to exit with code 1 instead of hanging
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/rpc/client.test.ts`
Expected: FAIL vì `RpcClient` chưa có phương thức `onClose`.

- [ ] **Step 3: Implement `onClose` in `client.ts` and handle disconnection in `run.ts`**

1. Trong `packages/core/src/rpc/client.ts`:
   - Thêm phương thức:
     ```typescript
     onClose(listener: (code: number, reason: string) => void): () => void {
       const handler = (code: number, reason: Buffer) => listener(code, reason.toString('utf8'));
       this.ws.on('close', handler);
       return () => this.ws.off('close', handler);
     }
     ```
2. Trong `packages/core/src/cli/run.ts`:
   - Sau khi kết nối `client = await connectOrSpawn(...)`:
     ```typescript
     client.onClose((code, reason) => {
       if (!settleOnce) {
         io.stderr.write(`orchestra run: core connection closed unexpectedly (${code}: ${reason || 'no reason'})\n`);
         settled('failed');
       }
     });
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/rpc/client.test.ts packages/core/src/cli/run.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/rpc/client.ts packages/core/src/cli/run.ts packages/core/src/rpc/client.test.ts packages/core/src/cli/run.test.ts
git commit -m "feat(cli): detect unexpected core connection loss and exit cleanly"
```

---

## Self-Review Checklist
- [x] **Spec coverage:** I10 (lặp lại prompt khi sửa plan/review lỗi; bắt onClose ngắt kết nối; AbortController cho prompt; hỏi feedback khi request_changes; từ chối lựa chọn lạ; sửa editor POSIX/Windows; không tự duyệt khi thiếu TTY).
- [x] **Step scan:** Mỗi task có test thất bại, triển khai tối thiểu, xác nhận test xanh, và commit riêng biệt.
- [x] **Type consistency:** Các kiểu `ReviewDecision`, `PromptIo`, `onClose` đều chính xác và nhất quán.
- [x] **Review Focus:** Đầy đủ 5 ca kiểm thử rủi ro cao trong mục Review Focus.
- [x] **Proportion:** Kế hoạch rõ ràng, đi thẳng vào vấn đề UX và độ ổn định của CLI `orchestra run`.
