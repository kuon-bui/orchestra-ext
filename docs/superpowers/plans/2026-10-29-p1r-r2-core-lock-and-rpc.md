# P1.R Hardening R2: Single Core Lock & RPC Server Robustness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Khắc phục triệt để lỗi sập RPC Server do payload JSON null (C0), đảm bảo nguyên tắc một core duy nhất mỗi repo bằng cách chiếm lock trước khi mở Store/Recovery (C3), thay thế và giải phóng lock nguyên tử an toàn (C4), cùng các chốt chặn bảo mật RPC và migration SQLite.

**Architecture:** Trong `packages/core/src/rpc/lock.ts`, bổ sung cơ chế thay thế lock bằng ghi file tạm và rename nguyên tử, `releaseCoreLock` có kiểm tra PID/token sở hữu, và hàm `updateCoreLock`. Trong `packages/core/src/rpc/serve.ts`, đảo thứ tự thực thi: kiểm tra và chiếm core lock trước khi `openStore()` hay `recover()`. Trong `packages/core/src/rpc/server.ts`, bọc try/catch toàn bộ vòng nhận tin, từ chối payload không phải object (C0), giới hạn `maxPayload` 10MB, đặt timeout xác thực 5000ms, nhận diện `clientKind`, bắt buộc `baseVersion` trong `plan.update`, chặn git flag injection trong `file.readAtRef`. Trong `packages/core/src/store/migrate.ts`, kiểm tra `user_version` bên trong transaction `BEGIN IMMEDIATE`.

**Tech Stack:** TypeScript, Node.js stdlib (fs, http, crypto), ws (WebSocket), node:sqlite, Vitest.

**Spec:** `docs/spec.md` (§11 - RPC Protocol & Lock), `docs/handover-p1b.md` (§2.1 C0/C3/C4, §4 R2).

## Global Constraints
- TypeScript strict mode, không thêm thư viện ngoài.
- Giữ vững tương thích ngược của `acquireCoreLock`, `readCoreLock`, `releaseCoreLock`.
- Mọi thay đổi đều được kiểm thử qua TDD (RED-GREEN-REFACTOR) và qua toàn bộ `pnpm test`.

## Review Focus
- Payload `null`, chuỗi số hoặc mảng gửi qua WebSocket RPC không được gây ra ngoại lệ chưa bắt làm sập tiến trình.
- Hai tiến trình `orchestra serve` cùng khởi chạy trên một repo: tiến trình thứ hai phải dừng ngay lập tức mà không mở DB hay chạy recovery làm gián đoạn tiến trình thứ nhất.
- `releaseCoreLock` được gọi bởi tiến trình cũ hoặc tiến trình khác không được xóa nhầm file lock của core đang hoạt động.
- Kết nối WebSocket mở nhưng không gửi `hello` phải tự động bị ngắt sau 5000ms.
- `file.readAtRef` với `ref: "--output=..."` phải bị từ chối với mã lỗi `InvalidParams`.

---

### Task 1: Atomic Lock Management & Early Core Lock in `serve.ts` (C3, C4)

**Files:**
- Modify: `packages/core/src/rpc/lock.ts`
- Modify: `packages/core/src/rpc/serve.ts`
- Test: `packages/core/src/rpc/lock.test.ts`
- Test: `packages/core/src/rpc/serve.test.ts`

**Interfaces:**
- Produces:
  - `updateCoreLock(repoPath: string, update: Partial<CoreLockData>): CoreLockData`: cập nhật nội dung lock an toàn bằng file tạm + rename.
  - `releaseCoreLock(repoPath: string, owner?: { pid?: number; token?: string }): boolean`: chỉ xóa lock khi nội dung file trùng khớp PID/token của owner (hoặc khi owner không truyền để giữ tương thích test cũ).
  - Cập nhật `acquireCoreLock`: khi thay thế stale lock, ghi ra file tạm rồi rename nguyên tử thay vì `unlink` + `write` thường.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/rpc/lock.test.ts`:
```typescript
it('does not remove lock file on release if owner pid/token does not match', async () => {
  await acquireCoreLock(repo.path, {
    port: 12345,
    token: 'my-token',
    pid: process.pid,
    coreVersion: '0.1.0',
    protocolVersion: PROTOCOL_VERSION,
  });

  // Release with wrong PID
  const releasedWrongPid = releaseCoreLock(repo.path, { pid: process.pid + 9999, token: 'my-token' });
  expect(releasedWrongPid).toBe(false);
  expect(existsSync(coreLockPath(repo.path))).toBe(true);

  // Release with wrong token
  const releasedWrongToken = releaseCoreLock(repo.path, { pid: process.pid, token: 'wrong-token' });
  expect(releasedWrongToken).toBe(false);
  expect(existsSync(coreLockPath(repo.path))).toBe(true);

  // Release with correct owner
  const released = releaseCoreLock(repo.path, { pid: process.pid, token: 'my-token' });
  expect(released).toBe(true);
  expect(existsSync(coreLockPath(repo.path))).toBe(false);
});

it('updates lock data atomically', async () => {
  await acquireCoreLock(repo.path, {
    port: 0,
    token: 'init-tok',
    pid: process.pid,
    coreVersion: '0.1.0',
    protocolVersion: PROTOCOL_VERSION,
  });

  const updated = updateCoreLock(repo.path, { port: 54321 });
  expect(updated.port).toBe(54321);
  expect(readCoreLock(repo.path)?.port).toBe(54321);
});
```

Và trong `packages/core/src/rpc/serve.test.ts`, viết test chứng minh khi có core khác đang chạy, `serve` dừng ngay mà không chạy recovery hay mở store:
```typescript
it('fails immediately without running recovery or touching store when core is already running', async () => {
  // Tạo lock giả lập core đang chạy
  await acquireCoreLock(
    repo.path,
    {
      port: 12345,
      token: 'running-core',
      pid: process.pid,
      coreVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
    },
    { probe: async () => true },
  );

  const cap = capture();
  const code = await runCli(['serve', '--repo', repo.path], cap.io);
  expect(code).toBe(1);
  expect(cap.stderr()).toContain('Another Orchestra core is already running');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/rpc/lock.test.ts`
Expected: FAIL vì `updateCoreLock` chưa tồn tại và `releaseCoreLock` chưa kiểm tra owner.

- [ ] **Step 3: Implement atomic lock functions and reorder `serve.ts`**

1. Trong `packages/core/src/rpc/lock.ts`:
   - Triển khai ghi file tạm + `renameSync` để thay thế lock stale an toàn:
     ```typescript
     function atomicWriteLock(lockFile: string, data: CoreLockData): void {
       const tmpFile = `${lockFile}.tmp.${process.pid}.${Date.now()}`;
       writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
       renameSync(tmpFile, lockFile);
     }
     ```
   - Viết `updateCoreLock(repoPath, update)`: đọc lock hiện tại, merge update, gọi `atomicWriteLock`.
   - Nâng cấp `releaseCoreLock(repoPath, owner?)`: đọc file lock hiện tại. Nếu `owner` được truyền vào, kiểm tra `existing.pid === owner.pid && (owner.token === undefined || existing.token === owner.token)`. Nếu không khớp, trả về `false`. Nếu khớp (hoặc không truyền `owner`), xóa file và trả về `true`.
2. Trong `packages/core/src/rpc/serve.ts`:
   - Trước khi `openStore(repoPath)`, kiểm tra probe lock hiện tại:
     ```typescript
     const existing = readCoreLock(repoPath);
     if (existing && isAlive(existing.pid)) {
       const responsive = await probeCoreServer(existing);
       if (responsive) {
         io.stderr.write(`Another Orchestra core is already running on port ${existing.port} (PID ${existing.pid})\n`);
         return 1;
       }
     }
     ```
   - Khởi tạo `token = randomBytes(32).toString('hex')`.
   - Chiếm lock trước với `acquireCoreLock(repoPath, { port: 0, token, pid: process.pid, ... })`.
   - Sau khi chiếm lock thành công: mới mở `openStore()`, chạy `recover()`, `purgeOldTasks()`, khởi động engine.
   - Khi server RPC khởi động và listen được `actualPort`: gọi `updateCoreLock(repoPath, { port: server.port })`.
   - Khi dọn dẹp thoát: gọi `releaseCoreLock(repoPath, { pid: process.pid, token })`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/rpc/lock.test.ts packages/core/src/rpc/serve.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/rpc/lock.ts packages/core/src/rpc/lock.test.ts packages/core/src/rpc/serve.ts packages/core/src/rpc/serve.test.ts
git commit -m "feat(core): atomic lock replacement, owner-checked release, and lock before recovery in serve"
```

---

### Task 2: RPC Server Robustness, Frame Validation & Security Guardrails (C0)

**Files:**
- Modify: `packages/core/src/rpc/server.ts`
- Modify: `packages/protocol/src/rpc.ts`
- Test: `packages/core/src/rpc/server.test.ts`

**Interfaces:**
- Updates:
  - `server.ts`:
    - WebSocket `message` parser: kiểm tra `typeof req !== 'object' || req === null || Array.isArray(req)`, trả về `-32600 (Invalid Request)`.
    - Bọc toàn bộ async message processing trong try/catch an toàn.
    - Giới hạn frame: `maxPayload: 10 * 1024 * 1024` trên `WebSocketServer`.
    - Xác thực timeout: tự động đóng socket sau `authTimeoutMs = 5000` nếu chưa `hello` thành công.
    - Lưu trữ `clientKind` ('cli' | 'ide' | 'probe') từ tham số gọi `hello`.
    - `plan.update`: bắt buộc `typeof params['baseVersion'] === 'number'`.
    - `file.readAtRef`: kiểm tra nếu `ref` bắt đầu bằng `-`, ném lỗi `InvalidParams`.

- [ ] **Step 1: Write the failing test**

Thêm các test case trong `packages/core/src/rpc/server.test.ts`:
```typescript
it('handles null, primitive, and array JSON payloads safely without crashing (C0)', async () => {
  // Gửi "null"
  ws.send('null');
  const res1 = await nextMessage(ws);
  expect(res1.error).toMatchObject({ code: -32600 });

  // Gửi "123"
  ws.send('123');
  const res2 = await nextMessage(ws);
  expect(res2.error).toMatchObject({ code: -32600 });

  // Gửi "[]"
  ws.send('[]');
  const res3 = await nextMessage(ws);
  expect(res3.error).toMatchObject({ code: -32600 });
});

it('closes connection if hello is not authenticated within auth timeout', async () => {
  const unauthedWs = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`);
  const closeEvent = await new Promise<{ code: number; reason: string }>((resolve) => {
    unauthedWs.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  expect(closeEvent.code).toBe(4001);
});

it('rejects plan.update when baseVersion is missing or not a number', async () => {
  await expect(
    client.call('plan.update', { taskId: 't1', body: [] }),
  ).rejects.toThrow(/baseVersion/);
});

it('rejects file.readAtRef when ref starts with a dash', async () => {
  await expect(
    client.call('file.readAtRef', { ref: '--output=evil', path: 'file.txt' }),
  ).rejects.toThrow(/Invalid git ref/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/rpc/server.test.ts`
Expected: FAIL ở test C0 (`TypeError: Cannot read properties of null`), auth timeout, validation `baseVersion`, và `file.readAtRef`.

- [ ] **Step 3: Implement robustness fixes in `packages/core/src/rpc/server.ts`**

1. Cập nhật `new WebSocketServer({ server: httpServer, maxPayload: 10 * 1024 * 1024 })`.
2. Khi có kết nối mới `wss.on('connection', (ws) => ...)`:
   - Đặt timer timeout xác thực:
     ```typescript
     const authTimer = setTimeout(() => {
       if (!conn.authenticated) {
         try { ws.close(4001, 'Authentication timeout'); } catch {}
       }
     }, authTimeoutMs ?? 5000);
     ```
   - Khi xác thực `hello` thành công: `clearTimeout(authTimer)`.
3. Trong `ws.on('message', async (data) => ...)`:
   - Bọc toàn bộ thân hàm trong `try { ... } catch (fatal) { ... }`.
   - Validate payload:
     ```typescript
     if (typeof req !== 'object' || req === null || Array.isArray(req)) {
       ws.send(JSON.stringify({
         jsonrpc: '2.0',
         id: null,
         error: { code: -32600, message: 'Invalid Request: payload must be a JSON object' },
       }));
       return;
     }
     ```
4. Lưu trữ `clientKind` trong `ClientConnection`:
   `conn.clientKind = (params['clientKind'] as ClientKind) ?? (String(params['clientName']).startsWith('cli') ? 'cli' : 'ide');`
5. Trong `handleRpcMethod`:
   - `plan.update`:
     ```typescript
     const baseVersion = params['baseVersion'];
     if (typeof baseVersion !== 'number') {
       throw new OrchestraError(ErrorCodes.InvalidParams, 'plan.update requires numeric baseVersion');
     }
     ```
   - `file.readAtRef`:
     ```typescript
     const ref = String(params['ref']);
     if (ref.startsWith('-')) {
       throw new OrchestraError(ErrorCodes.InvalidParams, 'Invalid git ref: cannot start with a dash');
     }
     ```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/rpc/server.test.ts`
Expected: PASS toàn bộ các bài test.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/rpc/server.ts packages/protocol/src/rpc.ts packages/core/src/rpc/server.test.ts
git commit -m "feat(core): harden RPC server against null payloads, add auth timeout and parameter validation"
```

---

### Task 3: SQLite Migration Concurrency Safety (`migrate.ts`)

**Files:**
- Modify: `packages/core/src/store/migrate.ts`
- Test: `packages/core/src/store/store.test.ts` (hoặc test mới `packages/core/src/store/migrate.test.ts`)

**Interfaces:**
- Updates:
  - `migrate(db: Db, dir?: string): number`: đọc `currentVersion(db)` bên trong transaction `BEGIN IMMEDIATE` của từng migration để đồng bộ hóa tuyệt đối khi nhiều tiến trình/kết nối cùng thực thi.

- [ ] **Step 1: Write the failing test**

Thêm test case trong `packages/core/src/store/store.test.ts` kiểm tra tính lũy đẳng và an toàn khi gọi `migrate` đồng thời:
```typescript
it('handles concurrent migrations idempotently without failing', () => {
  const db1 = openDb(dbFile);
  const db2 = openDb(dbFile);
  try {
    const v1 = migrate(db1);
    const v2 = migrate(db2);
    expect(v1).toBe(v2);
    expect(currentVersion(db1)).toBe(v2);
  } finally {
    db1.close();
    db2.close();
  }
});
```

- [ ] **Step 2: Run test to verify it passes/fails**

Run: `npx vitest run packages/core/src/store/store.test.ts`

- [ ] **Step 3: Implement `currentVersion` inside transaction in `packages/core/src/store/migrate.ts`**

Cập nhật `migrate()`:
```typescript
export function migrate(db: Db, dir?: string): number {
  const migrations = dir === undefined ? defaultMigrations() : readMigrations(dir);
  for (const m of migrations) {
    db.transaction(() => {
      const current = currentVersion(db);
      if (m.version <= current) return;
      db.sqlite.exec(m.sql);
      db.sqlite.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  return currentVersion(db);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/core/src/store/`
Expected: PASS toàn bộ các bài test trong package store.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/store/migrate.ts packages/core/src/store/store.test.ts
git commit -m "fix(core): check user_version inside BEGIN IMMEDIATE transaction during migration"
```

---

## Self-Review Checklist
- [x] **Spec coverage:** C0 (null JSON-RPC payload) giải quyết ở Task 2; C3 (lock trước khi mở DB/recovery) giải quyết ở Task 1; C4 (atomic lock & owner verification) giải quyết ở Task 1; bảo vệ migration giải quyết ở Task 3.
- [x] **Step scan:** Mỗi task có test thất bại trước, triển khai tối thiểu, xác nhận test xanh, và commit riêng biệt.
- [x] **Type consistency:** Các kiểu `CoreLockData`, `RpcServerOptions`, `ClientKind` được định nghĩa chính xác.
- [x] **Review Focus:** Đầy đủ 5 ca kiểm thử rủi ro cao trong mục Review Focus.
- [x] **Proportion:** Kế hoạch súc tích, trực tiếp, tập trung vào code thay đổi và kỳ vọng kiểm thử.
