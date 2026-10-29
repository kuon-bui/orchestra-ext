# P1.R Hardening R7: Sửa lỗi phát hiện khi review R6

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sửa các lỗi trong 4 commit R6 (`390017c`, `c4caeff`, `9b0b4df`, `7088857`): HEAD không qua `pnpm typecheck`, repo config sai làm **nới lỏng** quyền của user, `serve --port N` không bao giờ công bố port, lock stale vẫn race, recovery không kill được trên Windows 11/macOS và vẫn chạy lại subtask khi tiến trình mồ côi còn sống, deny list còn bypass.

**Architecture:** Không đổi kiến trúc. Mỗi task khoanh trong 1–2 file; Task 5 có thể cần một migration nhỏ cho `runs`.

**Tech Stack:** TypeScript strict, Node.js, Vitest, SQLite migrations.

**Spec:** `docs/handover-p1r.md` §3.7 (bảng phát hiện R6-1…R6-8); `docs/spec.md` §12 (repo chỉ được siết quyền), §13 (deny list, trust).

## Global Constraints

- TDD bắt buộc: mỗi lỗi có test đỏ trước khi sửa. Mỗi task commit riêng.
- Không thêm dependency.
- **Không chạy full `pnpm test` / e2e ca 10 khi chưa chắc mock guard còn nguyên** — agent thật tốn API. Unit test core: `cd packages/core && npx vitest run` (~2 phút, 888 tests).
- Trước mỗi commit: `pnpm typecheck` **và** `pnpm lint` phải sạch (R6 đã commit khi typecheck đỏ — đừng lặp lại).
- Task 1 làm trước tiên (mở khoá typecheck); các task 2–6 độc lập, có thể song song.

## Review Focus

- Home `permissions.defaultMode: read_only` + repo `permissions.defaultMode: "allow"` → effective vẫn `read_only`, deny list của home còn nguyên.
- `serve --port 4242` → sau khi listen, lock có `port: 4242`; `connectOrSpawn` kết nối được.
- Hai `acquireCoreLock` đồng thời trên lock stale → đúng một thắng.
- Windows 11 không có `wmic` (máy dev hiện tại, build 26200): recovery vẫn nhận diện và kill được agent mồ côi thật.
- PID sống nhưng không xác minh được → **không** clean worktree, subtask `blocked`, không `ready`.
- `echo "$(git push)"`, `sudo -u root git push`, `timeout 10 git push` với deny `git push *` → `deny`.

---

### Task 1: Sửa typecheck HEAD (R6-1)

**Files:**
- Modify: `packages/core/src/rpc/serve.ts:131-132`
- Modify: `packages/core/src/orchestrator/recovery.test.ts:438`

**Lỗi:** `pnpm typecheck` đỏ tại HEAD `1f56004`:
```
serve.ts(131,5): TS2322 '(subtaskId) => Promise<SubtaskRecord>' not assignable to '(subtaskId) => void | Promise<void>'
serve.ts(132,5): TS2322 (tương tự cho setSubtaskBlocked)
recovery.test.ts(438,18): TS2352 conversion to 'WorkspaceManager' may be a mistake
```

- [ ] **Step 1:** Trong `serve.ts`, bọc để bỏ giá trị trả về, giữ phong cách các callback bên cạnh:
  ```ts
  setSubtaskReady: async (subtaskId) => {
    await engine.taskService.transitionSubtask(subtaskId, 'ready', 'core_restart');
  },
  setSubtaskBlocked: async (subtaskId, reason) => {
    await engine.taskService.transitionSubtask(subtaskId, 'blocked', reason);
  },
  ```
- [ ] **Step 2:** `recovery.test.ts:438` đổi `as WorkspaceManager` thành `as unknown as WorkspaceManager` (giống các fake khác trong file nếu có).
- [ ] **Step 3:** `pnpm typecheck && pnpm lint` sạch; `npx vitest run packages/core/src/orchestrator/recovery.test.ts` PASS.
- [ ] **Step 4:** Commit `fix(core): restore typecheck after R6 recovery wiring`.

---

### Task 2: Repo config sai không được nới quyền của user (R6-2, **bảo mật**)

**Files:**
- Modify: `packages/core/src/config/load.ts` (khối repo layer ~dòng 104-125 và bước 4 ~dòng 142-165)
- Test: `packages/core/src/config/load.test.ts`

**Lỗi (đã tái hiện):** Home `{ defaultMode: 'read_only', network: 'deny', allowCommands: [], denyCommands: ['git push *', 'npm publish *'] }` + repo `{ permissions: { defaultMode: 'allow' } }` → effective permissions = `DEFAULT_CONFIG.permissions` (`ask`, `network: ask`, allow `npm run *`…, mất `npm publish *`). Nguyên nhân: khi repo permissions lỗi, code gán `repoConfig.permissions = DEFAULT_CONFIG.permissions` rồi `deepMerge` đè lên permissions của home (mảng bị thay thế). Repo không tin cậy có thể cố ý viết sai để xoá cấu hình chặt của user — vi phạm spec §12.

**Hướng sửa:**
1. Repo layer: permissions repo không hợp lệ → **bỏ hẳn** `repoConfig.permissions` (`delete`), ghi warning; giữ nguyên permissions của defaults+home.
2. Home layer: validate permissions của home ngay khi nạp (cùng kiểu probe); lỗi → thay permissions home bằng `DEFAULT_CONFIG.permissions` + warning, để base cho `tightenPermissions` luôn hợp lệ.
3. Bước 4 giữ làm lưới an toàn cuối, nhưng bỏ đẩy lỗi trùng lặp: hiện `errors.push(...validation.errors.filter(...))` rồi `errors.push(...otherErrors)` → lỗi ngoài permissions bị ghi hai lần. Chỉ đẩy errors của lần validate sau.

- [ ] **Step 1: Test đỏ**
  ```ts
  it('invalid repo permissions are ignored, never loosening home permissions', () => {
    // home: read_only / network deny / allow [] / deny ['git push *','npm publish *']
    // repo: { permissions: { defaultMode: 'allow' } } + roles planner mock-claude
    const loaded = loadConfig(repo, { homeDir: home });
    expect(loaded.config.permissions).toEqual(homePermissions);
    expect(loaded.config.roles?.planner).toBe('mock-claude');
    expect(loaded.warnings.some((w) => /permissions/.test(w))).toBe(true);
  });
  it('invalid home permissions fall back to defaults; valid repo still tightens', () => { /* home denyCommands: 'x' string; repo defaultMode read_only → read_only */ });
  it('non-permission errors are reported once', () => { /* lỗi ở /limits + /permissions → mỗi lỗi /limits xuất hiện đúng 1 lần */ });
  ```
- [ ] **Step 2:** Chạy `npx vitest run packages/core/src/config` — FAIL.
- [ ] **Step 3:** Sửa `load.ts` theo hướng trên. Test R6 hiện có (`fail-closes invalid permissions to DEFAULT_CONFIG.permissions…`) cần đổi kỳ vọng: không có home config thì effective = defaults (vẫn đúng), có home thì = home.
- [ ] **Step 4:** PASS + `pnpm typecheck`.
- [ ] **Step 5:** Commit `fix(config): ignore invalid repo permissions instead of resetting user permissions`.

---

### Task 3: `serve --port N` phải công bố port sau khi bind (R6-3)

**Files:**
- Modify: `packages/core/src/rpc/serve.ts:180-182`
- Test: `packages/core/src/rpc/serve.test.ts`

**Lỗi:** R6 cho `acquireCoreLock` luôn ghi `port: 0`, nhưng `runServe` chỉ `updateCoreLock` khi `server.port !== port`. Với `--port 4242`, `server.port === 4242` → lock kẹt `port: 0` suốt đời core. Hậu quả: `connectOrSpawn` (`rpc/client.ts:183-193`) chờ 3s rồi spawn core mới (core này đợi 5s ở nhánh `port === 0`, coi là đang chạy, thoát mã 3), client poll tới timeout → không kết nối được.

- [ ] **Step 1: Test đỏ** — `runServe(['--repo', repo, '--port', String(freePort)])`, đợi dòng `listening`, khẳng định `readCoreLock(repo)?.port === freePort`. (Lấy free port bằng `net.createServer().listen(0)` rồi đóng.)
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Bỏ điều kiện: luôn `updateCoreLock(repoPath, { port: server.port })`. Nên đổi `updateCoreLock` nhận thêm `token` và từ chối nếu token trên đĩa khác (đóng luôn Minor §3.2.3) — tuỳ chọn.
- [ ] **Step 4:** PASS. Commit `fix(rpc): always publish bound port in core lock`.

---

### Task 4: Thay lock stale phải loại trừ lẫn nhau (R6-4)

**Files:**
- Modify: `packages/core/src/rpc/lock.ts` (`acquireCoreLock`, nhánh stale ~dòng 165-199)
- Test: `packages/core/src/rpc/lock.test.ts`

**Lỗi:** `assertOwnsCoreLock` đọc lại ngay sau `rename` không đủ: A rename → A đọc (token A, OK) → B rename → B đọc (token B, OK) → **cả hai** tiếp tục chạy recovery. Kiểm tra chỉ bắt được trường hợp B rename chen giữa rename và read của A. Test R6 hiện chỉ mô phỏng "token trên đĩa khác", không mô phỏng hai tiến trình đan xen.

**Hướng sửa (khuyến nghị):** mutex claim bằng `wx`:
1. Khi thấy lock tồn tại và cần kiểm tra/thay: tạo `core.lock.claim` với `flag: 'wx'` (nội dung `{pid, at}`).
2. `EEXIST` → nếu claim của pid đã chết hoặc cũ hơn ~10s thì xoá và thử lại một lần; ngược lại throw `CoreAlreadyRunningError`/lỗi "lock contended".
3. Giữ claim: đọc lại lock, kiểm tra stale (logic hiện tại), `atomicWriteLock`, rồi xoá claim trong `finally`.
4. Giữ `assertOwnsCoreLock` sau cùng như phòng thủ thêm.

- [ ] **Step 1: Test đỏ** — lock stale (pid chết hoặc probe trả false); gọi hai `acquireCoreLock` song song với `probe` stub có `await delay(50)` để ép đan xen; khẳng định `Promise.allSettled` cho đúng **1** fulfilled, 1 rejected, và token trên đĩa = token của bên thắng.
- [ ] **Step 2:** FAIL (cả hai fulfilled).
- [ ] **Step 3:** Cài đặt claim mutex. Test claim mồ côi (pid chết) được dọn.
- [ ] **Step 4:** PASS toàn bộ `packages/core/src/rpc`. Commit `fix(rpc): serialize stale core lock takeover with claim file`.

---

### Task 5: Recovery I4 hoạt động thật + không chạy lại khi orphan còn sống (R6-5, R6-6)

**Files:**
- Modify: `packages/core/src/util/process-tree.ts` (`readProcessCmdline`, `isOrchestraRunProcess`)
- Modify: `packages/core/src/orchestrator/recovery.ts` (~dòng 82-126)
- Có thể: migration mới `packages/core/src/store/migrations/00X_run_pid_spawned_at.sql` + `run-manager.ts:184` (`onProcess`)
- Test: `packages/core/src/util/process-tree.test.ts`, `packages/core/src/orchestrator/recovery.test.ts`

**Lỗi R6-5 — nhận diện tiến trình không chạy được trên nền tảng chính:**
- Windows dùng `wmic`, nhưng `wmic` đã bị gỡ khỏi Windows 11 24H2+ (máy dev hiện tại, build 26200: `where wmic` → không có). `execFileSync` ném lỗi → `''` → `isOrchestraRunProcess` = false → **không bao giờ kill**.
- macOS không có `/proc` → luôn `''` → không bao giờ kill.
- Không kiểm tra thời điểm tạo tiến trình, trong khi mối lo gốc của I4 là **PID bị tái sử dụng**. Marker `'orchestra'` lại quá rộng (khớp mọi tiến trình có "orchestra" trong đường dẫn) và agent do user cấu hình (`config.command`, vd. `gemini --acp`) không bao giờ khớp.

**Lỗi R6-6 — fail-open sau khi bỏ kill:** khi PID sống nhưng không xác minh được, recovery chỉ log warning rồi vẫn `cleanWorktreeToCommit` + chuyển subtask `ready` → scheduler chạy run mới trên **cùng worktree** trong khi tiến trình cũ (nếu đúng là agent) vẫn ghi file.

**Hướng sửa:**
1. `getProcessInfo(pid): { cmdline: string; startedAtMs: number } | undefined`:
   - Windows: `powershell.exe -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter 'ProcessId=<pid>' | Select-Object CommandLine,@{n='Start';e={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress"` (timeout ~5s, `windowsHide`).
   - Linux: `/proc/<pid>/cmdline` + starttime từ `/proc/<pid>/stat` (field 22, chia `CLK_TCK`=100 thông thường, cộng `btime` trong `/proc/stat`).
   - macOS/khác: `ps -o lstart= -o command= -p <pid>`.
   - Lỗi/không có → `undefined`.
2. Xác minh danh tính bằng **thời điểm**, không bằng chuỗi: ghi `pid_spawned_at` (Date.now() trong `onProcess`, cần migration thêm cột) hoặc dùng `runs.started_at` nếu đã xác nhận nó được set ngay trước spawn. Kill chỉ khi `|info.startedAtMs - spawnedAt| <= 30s`. Cmdline chỉ dùng làm log.
3. Recovery fail-closed: PID sống mà `getProcessInfo` không xác minh được (undefined hoặc lệch thời gian) → **không** clean worktree, gọi `setSubtaskBlocked(subtask.id, 'orphan_process_unverified: pid <pid>')`. Chỉ clean + `ready` khi PID đã chết hoặc đã kill thành công.
4. Giữ các injectable `isAlive`/`killTree`, đổi `isOrchestraRunProcess` thành injectable `verifyRunProcess(run) => boolean`.

- [ ] **Step 1: Test đỏ (recovery, dùng injectable):**
  - pid sống, verify=false → `killTree` không gọi, `cleanWorktreeToCommit` không gọi, subtask `blocked` qua `setSubtaskBlocked`.
  - pid sống, verify=true → kill rồi clean rồi `ready`.
  - pid chết → không verify, clean, `ready`.
- [ ] **Step 2: Test đỏ (process-tree):** `getProcessInfo(process.pid)` trả cmdline chứa `node` và `startedAtMs` trong khoảng `[Date.now() - process.uptime()*1000 - 5000, Date.now()]` — chạy trên nền tảng hiện tại (Windows); pid không tồn tại → `undefined`.
- [ ] **Step 3:** Cài đặt. Kiểm tra thủ công trên Windows: thời gian gọi PowerShell (~0.5-1s/pid) chấp nhận được vì chỉ chạy lúc recovery.
- [ ] **Step 4:** PASS + typecheck. Commit `fix(recovery): verify orphan pid by start time; block when unverified`.

---

### Task 6: Deny list còn bypass (R6-7)

**Files:**
- Modify: `packages/core/src/policy/command-match.ts`
- Test: `packages/core/src/policy/command-match.test.ts`, `packages/core/src/policy/permission-broker.test.ts`

**Lỗi (đã tái hiện bằng `explain` với deny `git push *`, đều ra `ask / needs_user` thay vì `deny`):**

| Lệnh | Leaf hiện tại | Nguyên nhân |
| :--- | :--- | :--- |
| `echo "$(git push)"` | `echo "$(git push)"` | `extractSubstitutions` bỏ qua cả nội dung trong `"…"`; bash vẫn thực thi `$()`/backtick trong nháy kép (chỉ nháy đơn là literal) |
| ``echo "`git push`"`` | như trên | như trên |
| `sudo -u root git push` | `root git push` | bỏ qua cờ nhưng không bỏ giá trị của cờ (`-u root`) |
| `nice -n 10 git push` | `10 git push` | như trên |
| `exec -a x git push` | `x git push` | như trên |
| `timeout 10 git push` | `timeout 10 git push` | thiếu wrapper `timeout` |
| `cat <(git push)` | `cat <(git push)` | process substitution không được tách |
| `(git push)`, `{ git push; }` | `(git push)`, `{ git push` | subshell/group không được bóc |
| `if true; then git push; fi` | `then git push` | từ khoá shell không được bỏ |

Không có ca nào bị **auto-allow** (đều có shell syntax hoặc không nằm trong allow list), nhưng deny cứng bị hạ thành hỏi user — đúng loại lỗi R6 Task 3 định đóng.

**Hướng sửa:**
1. `extractSubstitutions`: chỉ bỏ qua nội dung trong nháy **đơn**; trong nháy kép vẫn trích `$(…)` và backtick. Thêm `<(…)` / `>(…)`.
2. Wrapper có cờ mang giá trị: `sudo` (`-u -g -C -D -h -p -r -t -U`), `nice` (`-n`), `exec` (`-a`), `timeout` (bỏ cờ `-s/-k` + giá trị, rồi bỏ đối số duration), `stdbuf` (`-i/-o/-e` dạng gộp). Thêm `doas`, `timeout`, `stdbuf`.
3. Bóc `(`, `)`, `{`, `}` ở đầu/cuối leaf và bỏ từ khoá đầu leaf: `then`, `do`, `else`, `elif`, `if`, `while`, `until`, `!`.
4. **Lưới an toàn (khuyến nghị):** sau khi tính leaf, nếu dòng lệnh có shell syntax mà không leaf nào khớp deny, quét bảo thủ: tách toàn dòng thành token theo khoảng trắng và ký tự `;&|(){}<>\`$"'`, chuẩn hoá exe (bỏ path/đuôi `.exe`), rồi kiểm tra phần literal của mỗi deny pattern (các token trước `*` đầu tiên, vd. `git push`) có xuất hiện như dãy token liên tiếp không → deny. Chấp nhận over-deny với deny list.

- [ ] **Step 1: Test đỏ** — `it.each` toàn bộ bảng trên → `deny / deny_list`. Thêm ca không được over-deny: `echo 'git push'` (nháy đơn, literal) — chốt hành vi mong muốn (nếu dùng lưới an toàn ở bước 4 thì ca này sẽ deny; ghi rõ là chấp nhận và test pin `deny`).
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Cài đặt 1–4.
- [ ] **Step 4:** PASS toàn bộ `packages/core/src/policy`. Commit `fix(policy): close quoted substitution, wrapper-option and grouping deny bypasses`.

---

## Kết thúc

- [ ] `pnpm typecheck && pnpm lint` sạch; `cd packages/core && npx vitest run` xanh.
- [ ] Cập nhật `docs/handover-p1r.md` §1 (HEAD, số test) và đánh dấu R6-1…R6-8 trong §3.7.
