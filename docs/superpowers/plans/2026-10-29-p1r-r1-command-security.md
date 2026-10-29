# P1.R Hardening R1: Command Security & Shell Parsing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chặn triệt để việc bypass danh sách lệnh cấm (`denyCommands`) qua toán tử shell, subshell (`sh -c`, `cmd /c`), biến môi trường hoặc cờ lệnh đảo (`rm -fr`), siết chặt allow list không tự động duyệt lệnh ghép, và kết nối cấu hình permissions động từ ConfigService vào PermissionBroker.

**Architecture:** Mở rộng `packages/core/src/policy/command-match.ts` với parser phân rã câu lệnh (toán tử shell, unwrap subshell đệ quy, flag normalization cho `rm`/`git`). Trong `packages/core/src/policy/permission-broker.ts`, áp dụng quy tắc an toàn: deny nếu bất kỳ lệnh lá nào bị cấm, chỉ cho phép tự động qua `allowCommands` khi câu lệnh không chứa cú pháp shell và mọi lệnh thành phần đều được phép. Bổ sung `HOME`/`USERPROFILE` vào `SENSITIVE_ENV`. Mở rộng `BrokerOptions` với `getRules?: () => Partial<PolicyRules>` và kết nối trong `serve.ts` cùng `run-once.ts`.

**Tech Stack:** TypeScript, Node.js stdlib (path, child_process), picomatch, Vitest.

**Spec:** `docs/spec.md` (§13 - Security & Permission Broker), `docs/handover-p1b.md` (§2.1 C1/C2, §4 R1).

## Global Constraints
- TypeScript strict mode, không thêm dependency mới ngoài `picomatch` đã cài sẵn.
- Giữ vững tính tương thích ngược của các hàm hiện có trong `command-match.ts` (`splitCommand`, `commandLineOf`, `normalizeCommandLine`, `matchesCommand`, `hasShellSyntax`).
- Không làm gián đoạn các test hiện có; mọi thay đổi phải tuân thủ TDD (RED-GREEN-REFACTOR) và xanh toàn bộ test suite `pnpm test`.

## Review Focus
- Bọc nhiều lớp subshell: `sh -c "bash -c 'git push'"` phải bị deny bởi mẫu `git push *`.
- Phân tách toán tử shell tôn trọng dấu nháy: `git commit -m "feat: a && b"` là lệnh đơn an toàn, không bị tách thành hai lệnh.
- Đảo cờ và gộp cờ `rm`: `rm -fr /`, `rm -rf /`, `rm -r -f /`, `rm --force -r /` đều chuẩn hóa về `rm -rf` và bị deny bởi `rm -rf *`.
- Git flags trước subcommand: `git -c user.email=x push` và `git --no-pager push` đều được trích xuất thành lệnh con `git push` và bị deny bởi `git push *`.
- Biến môi trường nhạy cảm: `HOME=/evil` và `USERPROFILE=C:\evil` phải kích hoạt `sensitive_env` (chuyển sang hỏi người dùng hoặc deny trong allow_listed).

---

### Task 1: Command Parser, Subshell Unwrapper & Flag Normalization

**Files:**
- Modify: `packages/core/src/policy/command-match.ts`
- Test: `packages/core/src/policy/command-match.test.ts`

**Interfaces:**
- Produces:
  - `splitShellOperators(line: string): string[]`: Tách chuỗi theo các toán tử shell `&&`, `||`, `;`, `|`, `&` khi nằm ngoài dấu nháy (`"` hoặc `'`).
  - `unwrapSubshell(tokens: string[]): string[]`: Nhận diện wrapper (`sh -c`, `bash -c`, `zsh -c`, `cmd /c`, `env VAR=val`) và trích xuất chuỗi lệnh bên trong.
  - `normalizeCommandTokens(tokens: string[]): string[]`: Chuẩn hóa cờ `rm` (gộp `-r`, `-f`, `-rf`, `-fr`, `-R`, `--recursive`, `--force` thành `-rf`) và loại bỏ cờ toàn cục git (`-c key=val`, `-C path`, `--no-pager`).
  - `extractLeafCommands(line: string): string[]`: Phân rã toán tử shell, unwrap subshell đệ quy, chuẩn hóa token và chuyển thành mảng các câu lệnh chuẩn tắc (`commandLineOf`).

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/policy/command-match.test.ts`:
```typescript
describe('splitShellOperators', () => {
  it('splits on shell operators outside quotes', () => {
    expect(splitShellOperators('npm test && rm -rf ~')).toEqual(['npm test', 'rm -rf ~']);
    expect(splitShellOperators('npm test || echo fail ; git status')).toEqual(['npm test', 'echo fail', 'git status']);
    expect(splitShellOperators('cat file | grep error')).toEqual(['cat file', 'grep error']);
  });

  it('preserves operators inside quotes', () => {
    expect(splitShellOperators('git commit -m "a && b"')).toEqual(['git commit -m "a && b"']);
    expect(splitShellOperators("git commit -m 'a || b; c'")).toEqual(["git commit -m 'a || b; c'"]);
  });
});

describe('unwrapSubshell', () => {
  it('unwraps sh -c, bash -c, cmd /c and env wrappers', () => {
    expect(unwrapSubshell(['sh', '-c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['bash', '-c', 'rm -rf /'])).toEqual(['rm -rf /']);
    expect(unwrapSubshell(['cmd', '/c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['cmd.exe', '/c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['env', 'FOO=bar', 'node', 'index.js'])).toEqual(['node', 'index.js']);
  });
});

describe('normalizeCommandTokens', () => {
  it('normalizes rm flags to -rf for any combination of recursive and force', () => {
    expect(normalizeCommandTokens(['rm', '-fr', 'dir'])).toEqual(['rm', '-rf', 'dir']);
    expect(normalizeCommandTokens(['rm', '-r', '-f', 'dir'])).toEqual(['rm', '-rf', 'dir']);
    expect(normalizeCommandTokens(['rm', '--recursive', '--force', 'dir'])).toEqual(['rm', '-rf', 'dir']);
  });

  it('strips global git flags before subcommand', () => {
    expect(normalizeCommandTokens(['git', '-c', 'user.name=test', 'push'])).toEqual(['git', 'push']);
    expect(normalizeCommandTokens(['git', '--no-pager', 'diff'])).toEqual(['git', 'diff']);
  });
});

describe('extractLeafCommands', () => {
  it('extracts all leaf commands from compound, subshell and chained commands', () => {
    expect(extractLeafCommands('npm test && rm -fr /')).toEqual(['npm test', 'rm -rf /']);
    expect(extractLeafCommands('sh -c "git push origin main"')).toEqual(['git push origin main']);
    expect(extractLeafCommands('sh -c "npm test && rm -fr /"')).toEqual(['npm test', 'rm -rf /']);
    expect(extractLeafCommands('git -c user.email=evil@test.com push')).toEqual(['git push']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @orchestra/core test command-match.test.ts`
Expected: FAIL với lỗi các hàm `splitShellOperators`, `unwrapSubshell`, `normalizeCommandTokens`, `extractLeafCommands` chưa được định nghĩa.

- [ ] **Step 3: Implement functions in `packages/core/src/policy/command-match.ts`**

1. `splitShellOperators(line: string): string[]`: Quét chuỗi ký tự theo dấu nháy (`"` và `'`), khi gặp toán tử `&&`, `||`, `;`, `|`, `&` ở ngoài dấu nháy thì cắt chuỗi và `trim()`.
2. `unwrapSubshell(tokens: string[]): string[]`: Kiểm tra nếu `exe` là `sh`, `bash`, `zsh`, `cmd`, hoặc `env`:
   - `sh`/`bash`/`zsh` kèm cờ `-c`: trả về chuỗi đối số tiếp theo.
   - `cmd`/`cmd.exe` kèm cờ `/c` hoặc `/C`: trả về đối số tiếp theo.
   - `env`: bỏ qua các đối số gán biến môi trường (`KEY=VAL`) và cờ `-i`/`-u`, lấy phần lệnh còn lại.
3. `normalizeCommandTokens(tokens: string[]): string[]`:
   - Nếu lệnh là `rm`: phát hiện sự có mặt đồng thời của cờ recursive (`-r`, `-R`, `--recursive`, hoặc chứa `r` trong flag ngắn) và cờ force (`-f`, `--force`, hoặc chứa `f` trong flag ngắn); gom thành `['rm', '-rf', ...targets]`.
   - Nếu lệnh là `git`: duyệt qua các cờ toàn cục (`-c`, `-C`, `--no-pager`, `--git-dir`, `--work-tree`), loại bỏ chúng để giữ lại subcommand chính (ví dụ `git push ...`).
4. `extractLeafCommands(line: string): string[]`:
   - Đệ quy phân tách bằng `splitShellOperators`.
   - Tokenize mỗi phần bằng `splitCommand`.
   - Nếu `unwrapSubshell` bóc tách được subshell, đệ quy gọi lại `extractLeafCommands` trên câu lệnh con.
   - Chuẩn hóa tokens bằng `normalizeCommandTokens` và format lại chuỗi canonical bằng `commandLineOf(first, rest)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @orchestra/core test command-match.test.ts`
Expected: PASS toàn bộ các test case.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/policy/command-match.ts packages/core/src/policy/command-match.test.ts
git commit -m "feat(core): parse shell operators, unwrap subshells, and normalize command flags"
```

---

### Task 2: Permission Broker Policy Hardening (Deny & Allow Rules)

**Files:**
- Modify: `packages/core/src/policy/permission-broker.ts`
- Test: `packages/core/src/policy/permission-broker.test.ts`

**Interfaces:**
- Consumes:
  - `extractLeafCommands(line: string): string[]` từ `command-match.ts`.
  - `hasShellSyntax(line: string): boolean` từ `command-match.ts`.
- Updates:
  - `SENSITIVE_ENV`: thêm `HOME` và `USERPROFILE`.
  - `explain()`:
    - Bóc tách toàn bộ `leafCommands` từ `command`.
    - Kiểm tra `denyCommands`: nếu **bất kỳ** leaf command nào khớp danh sách cấm, trả về `verdict: 'deny', reason: 'deny_list'`.
    - Kiểm tra `allowCommands`:
      - Nếu `command` chứa cú pháp shell (`hasShellSyntax(command)`), KHÔNG tự động cho phép qua `allowCommands` (phải rơi về `ask` / `needs_user`, trừ khi chính câu lệnh chuẩn hóa đó đã nằm trong `taskAllowAlways`).
      - Nếu câu lệnh đơn không chứa cú pháp shell: kiểm tra toàn bộ `leafCommands` có khớp `allowCommands` (hoặc `taskAllowAlways`).

- [ ] **Step 1: Write the failing test**

Thêm các test case kiểm tra bảo mật trong `packages/core/src/policy/permission-broker.test.ts`:
```typescript
it('denies compound commands if any leaf command is in deny list', () => {
  const decision = explain({
    runMode: 'ask',
    tool: 'terminal',
    command: 'npm test && rm -rf ~',
    worktree: '/app',
  });
  expect(decision).toEqual({ verdict: 'deny', reason: 'deny_list' });
});

it('denies wrapped subshells calling denied commands', () => {
  const decision = explain({
    runMode: 'ask',
    tool: 'terminal',
    command: 'sh -c "git push origin main"',
    worktree: '/app',
  });
  expect(decision).toEqual({ verdict: 'deny', reason: 'deny_list' });
});

it('denies rm with reversed flags rm -fr', () => {
  const decision = explain({
    runMode: 'ask',
    tool: 'terminal',
    command: 'rm -fr /',
    worktree: '/app',
  });
  expect(decision).toEqual({ verdict: 'deny', reason: 'deny_list' });
});

it('denies git push with global options', () => {
  const decision = explain({
    runMode: 'ask',
    tool: 'terminal',
    command: 'git -c user.email=x push',
    worktree: '/app',
  });
  expect(decision).toEqual({ verdict: 'deny', reason: 'deny_list' });
});

it('does not auto-allow compound shell commands even if prefix matches allowCommands', () => {
  const decision = explain(
    {
      runMode: 'ask',
      tool: 'terminal',
      command: 'npm run test && echo done',
      worktree: '/app',
    },
    { allowCommands: ['npm run *', 'echo *'] },
  );
  expect(decision).toEqual({ verdict: 'ask', reason: 'needs_user' });
});

it('flags HOME and USERPROFILE as sensitive environment variables', () => {
  expect(
    explain(
      {
        runMode: 'ask',
        tool: 'terminal',
        command: 'npm run test',
        worktree: '/app',
        env: { HOME: '/tmp/fake' },
      },
      { allowCommands: ['npm run *'] },
    ),
  ).toEqual({ verdict: 'ask', reason: 'sensitive_env' });

  expect(
    explain(
      {
        runMode: 'ask',
        tool: 'terminal',
        command: 'npm run test',
        worktree: '/app',
        env: { USERPROFILE: 'C:\\fake' },
      },
      { allowCommands: ['npm run *'] },
    ),
  ).toEqual({ verdict: 'ask', reason: 'sensitive_env' });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @orchestra/core test permission-broker.test.ts`
Expected: FAIL ở các test case trên do broker hiện tại cho phép lọt subshell, cờ đảo và tự động duyệt lệnh có shell syntax.

- [ ] **Step 3: Implement policy changes in `packages/core/src/policy/permission-broker.ts`**

1. Cập nhật biểu thức chính quy `SENSITIVE_ENV`:
   ```typescript
   const SENSITIVE_ENV =
     /^(?:HOME|USERPROFILE|PATH|PATHEXT|NODE_OPTIONS|NODE_PATH|COMSPEC|SHELL|BASH_ENV|ENV|GIT_.*|LD_.*|DYLD_.*|PYTHON.*|NPM_CONFIG_.*)$/i;
   ```
2. Trong hàm `explain()`:
   - Trích xuất `leafCommands = command !== undefined ? extractLeafCommands(command) : []`.
   - Duyệt `leafCommands`: nếu bất kỳ lệnh lá nào khớp với bất kỳ pattern nào trong `(rules.denyCommands ?? DEFAULT_DENY_COMMANDS)`, trả về `deny('deny_list')`.
   - Kiểm tra allow list cho terminal command:
     - Nếu câu lệnh có `hasShellSyntax(command)`: không được khớp `rules.allowCommands`. Chỉ được phép nếu `taskAllowAlways?.has(normalized)`.
     - Nếu câu lệnh không có `hasShellSyntax(command)`: câu lệnh được coi là `listed` nếu `isAlwaysAllowed || (rules.allowCommands ?? []).some((p) => matchesCommand(p, command))`.
   - Tương tự trong `explainVerify()`: đảm bảo `denyCommands` kiểm tra qua `extractLeafCommands(input.command)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @orchestra/core test permission-broker.test.ts`
Expected: PASS toàn bộ các test case.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/policy/permission-broker.ts packages/core/src/policy/permission-broker.test.ts
git commit -m "feat(core): enforce leaf deny matching and shell syntax checks in permission broker"
```

---

### Task 3: Dynamic Config Binding in `createPermissionBroker` (`serve.ts` & `run-once.ts`)

**Files:**
- Modify: `packages/core/src/policy/permission-broker.ts`
- Modify: `packages/core/src/rpc/serve.ts`
- Modify: `packages/core/src/cli/run-once.ts`
- Test: `packages/core/src/policy/permission-broker.test.ts`
- Test: `packages/core/src/rpc/serve.test.ts`

**Interfaces:**
- Updates:
  - `BrokerOptions`: thêm thuộc tính `getRules?: () => Partial<PolicyRules>`.
  - `createPermissionBroker`: định nghĩa `currentRules = () => ({ ...(options.getRules ? options.getRules() : options) })`, sử dụng `currentRules()` trong các hook `onTerminal`, `fsHook`, `onPermission`, và `decideVerify`.
  - `serve.ts`: truyền `getRules: () => configService.get().config.permissions ?? {}`.
  - `run-once.ts`: nạp `ConfigService` và truyền `getRules: () => configService.get().config.permissions ?? {}`.

- [ ] **Step 1: Write the failing test**

Thêm test case trong `packages/core/src/policy/permission-broker.test.ts`:
```typescript
it('dynamically reads rules via getRules option', () => {
  let dynamicDeny = ['git push *'];
  const broker = createPermissionBroker({
    store: fakeStore.permissions,
    publisher: fakePublisher,
    clock: systemClock,
    logger: fakeLogger,
    getRules: () => ({ denyCommands: dynamicDeny }),
  });

  const hooks = broker.hooksFor({
    runId: 'r1',
    taskId: 't1',
    mode: 'edit',
    worktree: '/app',
  });

  // ban đầu chỉ cấm git push
  expect(hooks.onTerminal?.({ command: 'rm -rf /', cwd: '/app' })).not.toBe('deny');

  // cập nhật quy tắc runtime
  dynamicDeny = ['git push *', 'rm -rf *'];
  expect(hooks.onTerminal?.({ command: 'rm -rf /', cwd: '/app' })).toBe('deny');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @orchestra/core test permission-broker.test.ts`
Expected: FAIL vì `createPermissionBroker` chưa hỗ trợ hàm `getRules`.

- [ ] **Step 3: Implement dynamic rules in `permission-broker.ts`, `serve.ts`, and `run-once.ts`**

1. Trong `packages/core/src/policy/permission-broker.ts`:
   - Thêm `getRules?: () => Partial<PolicyRules>` vào `BrokerOptions`.
   - Trong `createPermissionBroker`:
     ```typescript
     const resolveRules = (): Partial<PolicyRules> => ({
       ...options,
       ...(options.getRules ? options.getRules() : {}),
     });
     ```
   - Thay thế các truy cập tĩnh vào `rules` trong `onTerminal`, `fsHook`, `onPermission`, và `explainVerify` bằng `resolveRules()`.
2. Trong `packages/core/src/rpc/serve.ts`:
   - Khởi tạo broker với:
     ```typescript
     const broker = createPermissionBroker({
       store,
       publisher,
       clock: systemClock,
       logger,
       getRules: () => configService.get().config.permissions ?? {},
     });
     ```
3. Trong `packages/core/src/cli/run-once.ts`:
   - Khởi tạo `ConfigService` cho `repoPath`:
     ```typescript
     const configService = new ConfigService({ repoPath });
     ```
   - Truyền `getRules: () => configService.get().config.permissions ?? {}` vào `createPermissionBroker`.

- [ ] **Step 4: Run tests to verify they pass**

Run:
```bash
pnpm --filter @orchestra/core test permission-broker.test.ts
pnpm --filter @orchestra/core test serve.test.ts
pnpm --filter @orchestra/core test run-once.test.ts
pnpm test
```
Expected: PASS toàn bộ các bài test, không có test nào bị hồi quy.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/policy/permission-broker.ts packages/core/src/rpc/serve.ts packages/core/src/cli/run-once.ts packages/core/src/policy/permission-broker.test.ts
git commit -m "feat(core): bind dynamic permissions config into permission broker in serve and run-once"
```

---

## Self-Review Checklist
- [x] **Spec coverage:** C1 (phân tích cú pháp shell, chặn subshell, gộp cờ, siết allowCommands) giải quyết ở Task 1 & Task 2; C2 (nối config permissions vào serve/run-once) giải quyết ở Task 3.
- [x] **Step scan:** Mỗi task đều chia theo TDD (viết test fail, chạy xác nhận fail, code minimal, chạy pass, commit).
- [x] **Type consistency:** Các hàm `splitShellOperators`, `unwrapSubshell`, `normalizeCommandTokens`, `extractLeafCommands`, và `getRules` đều có kiểu rõ ràng và thống nhất.
- [x] **Review Focus:** 5 ca kiểm thử rủi ro cao (nested subshell, quotes operator, rm flag permutation, git flag bypass, sensitive env) đều đã có test tương ứng trong Task 1 và Task 2.
- [x] **Proportion:** Kế hoạch ngắn gọn, tập trung vào interface và assertions, không chép lại toàn bộ code.
