# Handover — Orchestra, sau P0 (2026-10-26)

Tài liệu cho người hoặc agent tiếp nhận làm P1. Đọc hết file này trước khi mở code.

## 1. Trạng thái

- **P0 (Task 1–10) xong, cổng G0 đạt.** HEAD `0b9caa6` trên nhánh `main` (repo cục bộ, chưa có remote). `pnpm typecheck`, `pnpm lint`, `pnpm test` xanh: 414 test qua, 2 test bỏ qua có chủ đích trên Windows.
- **Bằng chứng G0** (chạy bằng Claude Code thật qua `claude-agent-acp` 0.95.0): `run-once` sửa `src/math.js` trong worktree, broker tự cho phép quyền sửa vì nằm trong worktree, run kết thúc `end_turn`. Commit nằm trên `orchestra/<id>-R1`, SQLite có đủ sự kiện và dòng `runs` (PID, chi phí), transcript không lộ khóa bí mật, repo chính không đổi. Chi phí khoảng 0,14–0,39 USD mỗi lần.
- **Việc tiếp theo: P1 = Task 11 → Task 25** trong `docs/plan.md`, dừng ở cổng **G1**. Người dùng chưa xác nhận bắt đầu P1. Hỏi lại người dùng nếu chưa có lệnh rõ ràng.

## 2. Đọc theo thứ tự này

1. `docs/conventions.md`: ràng buộc chung (toolchain, phân tầng, quy tắc Windows, test, commit). **Bắt buộc.**
2. `docs/plan.md`: kế hoạch theo task. Mỗi `## Task N` là một brief tự đủ. P1 bắt đầu ở Task 11.
3. `docs/decisions.md`: mọi quyết định ngoài đặc tả, kể cả các chỗ **sửa đặc tả** (tên nhánh, hook). Mâu thuẫn với `spec.md` thì `decisions.md` thắng ở những điểm nó ghi rõ.
4. `docs/spec.md`: đặc tả gốc (tiếng Việt), chỉ đọc các mục mà task trỏ tới.
5. `docs/acp-notes.md`: sự thật đã kiểm chứng về ACP SDK và các adapter.
6. `docs/review-log-p0.md`: sổ review P0 gồm các quyết định, điểm chuyển tiếp theo task và các lỗi nhỏ để dành.
7. `docs/roadmap.md`: lộ trình P0–P4 (tiếng Việt), chỉ để định hướng.

## 3. Cách đã làm P0 (nên giữ cho P1)

- Mỗi task: một implementer (agent con) đọc brief, làm, test, commit với tiền tố mã task (`P1.1: …`). Sau đó một reviewer độc lập chấm hai mặt: đúng yêu cầu và chất lượng code. Lỗi Critical/Important đi vào vòng sửa (tối đa 5 vòng) rồi re-review phạm vi hẹp. Lỗi Minor ghi vào sổ, để dành cho lần review cuối toàn nhánh.
- Quy trình dùng skill `superpowers:subagent-driven-development`. Brief được tách từ `docs/plan.md` bằng script `task-brief` của skill. Sổ, brief, báo cáo và gói diff nằm trong `.superpowers/sdd/plan/` (git bỏ qua). Hai file hợp đồng dùng lại được là `implementer-contract.md` và `reviewer-contract.md` trong thư mục đó; nếu mất thì dựng lại từ template của skill.
- Reviewer liên tục bắt được lỗi bảo mật thật: rò khóa bí mật sau ký tự thoát JSON, lệnh xóa đệ quy đường dẫn tùy ý, env của agent điều khiển việc chọn binary, quyền `edit` không có `locations` được tự cho phép. **Không bỏ bước review.**
- Ước lượng chi phí agent con: task nhỏ khoảng 50–100k token, task lớn (AcpAdapter, RunManager) 200–270k token. Task nhạy cảm bảo mật thì dùng model mạnh nhất cho cả implementer lẫn reviewer.

## 4. Môi trường máy dev

- Windows 11, Git Bash, Node **25.9.0**, pnpm **11.18.0**, git **2.55** (`engines.node >=24`, CI định dùng Node 24). TypeScript 6.0.3: TS 7 phá peer range của typescript-eslint.
- Node chạy thẳng `.ts`, không có bước build khi phát triển. Chỉ dùng cú pháp xóa được (không enum, namespace, parameter property). Import tương đối có đuôi `.ts`.
- **Không có CLI `claude`/`codex` trên PATH.** Không cần: hai adapter là dependency ghim của core và tự mang runtime. Thông tin đăng nhập có sẵn ở `~/.claude/.credentials.json` và `~/.codex/`.
- **Giới hạn Windows:** đường dẫn worktree tối đa 215 ký tự (đã đo trên git 2.55; core kiểm tra trước và báo lỗi rõ). Khi thử với agent thật, đặt `ORCHESTRA_HOME` ngắn, ví dụ `C:/Users/kuon/AppData/Local/Temp/og0`.
- Test luôn đặt `ORCHESTRA_HOME` vào thư mục tạm; không test nào được chạm home thật hay gọi agent thật.
- CI (`.github/workflows/ci.yml`, ma trận 3 hệ điều hành) **chưa chạy lần nào** vì chưa có remote. Các test POSIX (dọn tiến trình mồ côi, bit exec) mới chỉ được viết, chưa từng chạy.

## 5. Những gì đã có (P1 xây trên đây)

| Thư mục | Nội dung chính |
|---|---|
| `packages/protocol` | `AgentEvent`, state/kind unions, `plan.v1`/`report.v1`/`review.v1`/`config.v1` + validator ajv, method/event RPC (§9), `OrchestraError` + mã lỗi |
| `packages/mock-agent` | Agent ACP chạy theo kịch bản (`MOCK_AGENT_MAIN`, `scenarioPath()`, env `ORCHESTRA_MOCK_SCENARIO`); kịch bản: plan-ok, implement-ok, review-approve, review-request-changes, permission, hang, crash, bad-schema |
| `core/src/store` | `openStore(repo)` → `db` (`transaction()` không lồng, từ chối callback async), `events` (`append` trong giao dịch, `since`), repos các bảng §6, `createEventPublisher` (ghi rồi mới phát), `transcript.ts` (JSONL đã lọc bí mật) |
| `core/src/workspace` | `GitCli` (thử lại khi gặp `index.lock`), `WorkspaceManager`: worktree, `commitAll`, `diff`, `checkMerge` (`merge-tree --write-tree`), `mergeNoFf`, `readFileAtRef`, `stashUncommitted`, `statusSnapshot`/`mainRepoUnchanged`, xóa worktree có chặn đường dẫn |
| `core/src/agents` | `AgentAdapter`/`AgentSession`/`SessionHooks`, `AcpAdapter` (fs/terminal có chặn, timeout idle/hard, dọn cây tiến trình), `AgentRegistry` (health probe, `builtinAgents`, `resolveBundledBin`), lỗi `RunTimeoutError`/`AgentCrashedError` |
| `core/src/policy` | `createPermissionBroker` (bản tối thiểu: deny list, ngoài worktree, read_only, env nhạy cảm → hỏi), `matchesCommand` |
| `core/src/orchestrator` | `RunManager.start()` → `{ runId, done }` (không bao giờ reject), gom `run.output` theo 50 ms, chi phí cộng dồn |
| `core/src/cli` | `main.ts` (router), `run-once` (cờ ẩn `--agent mock`, `--agent-command`), bộ hỏi quyền qua stdin, hiển thị sự kiện |
| `core/src/util` | paths (băm repo 16 hex), ids (ULID), log, redact, event-bus, path-guard, process-tree, which (shim `.cmd` của npm) |
| `e2e/` | `fixtures/sample-repo` + `helpers/make-sample-repo.ts` |
| `scripts/build-sea.mjs` | `pnpm build:sea` → `dist/sea/orchestra-core.exe` (92 MB, `node --build-sea`, migration nhúng qua `define`) |

## 6. Quyết định quan trọng (đã ghi trong `docs/decisions.md`)

- **Tên nhánh (sửa §8):** nhánh tích hợp `orchestra/<task-id>`, nhánh subtask `orchestra/<task-id>-<key>`, nhánh plan `-plan`, nhánh run-once `-R1`. Git không cho `orchestra/T` và `orchestra/T/k` cùng tồn tại.
- **Hook của người dùng không chạy** trong các lệnh git của Orchestra: `-c core.hooksPath=<dataDir>/empty-hooks`.
- **RunManager sở hữu `runs.state`.** Quy tắc "chỉ TaskService ghi state" áp cho task và subtask.
- **Usage từ ACP v1:** `costUsd` là chi phí cộng dồn theo session (lấy giá trị mới nhất, không cộng). `used`/`size` không phải số token. Ngân sách token chỉ áp dụng khi agent báo token; ngân sách tiền là chính.
- **Timeout:** luồng sự kiện trả `done{error}` rồi ném `RunTimeoutError`. Đồng hồ idle dừng trong lúc chờ core. Hết giờ thì vẫn tính hết giờ dù agent trả `end_turn` trong lúc được thêm thời gian hủy.
- **Env của lệnh terminal:** dò binary theo PATH của core. Env do agent gửi được đưa cho broker; khóa nhạy cảm (PATH, NODE_OPTIONS, GIT_*, LD_*, …, so không phân biệt hoa thường) không bao giờ tự cho phép.
- **Quyền fs:** chỉ tự cho phép khi mọi `locations` là đường dẫn tuyệt đối, không rỗng và nằm trong worktree. `move`/`delete` luôn hỏi. Đường dẫn `../x` bị từ chối.
- **Đã chốt trước cho P1:** front-matter của `ORCHESTRA_TASK.md` làm ngay ở Task 13. Subtask không có trạng thái `paused`. Kế hoạch sai được yêu cầu lại tối đa 2 lần. Hết lượt sửa verify thì task về `awaiting_user_review` kèm cờ `verifyFailed`.

## 7. Chuyển tiếp theo task P1 (phải xử lý khi làm task đó)

| Task | Việc phải nhớ |
|---|---|
| 11 (Config) | Validate kết quả **đã gộp**, không validate từng lớp: `config.v1` bắt `transport`/`command` cho mỗi agent, nên lớp chỉ ghi đè `maxConcurrent` sẽ fail nếu validate riêng |
| 13 (ContextBuilder) | Thêm front-matter (`kind`, `taskId`, `subtaskKey`, `round`) vào `ORCHESTRA_TASK.md`; `ORCHESTRA_DIFF.patch` đã có trong danh sách exclude |
| 19 (Permission đầy đủ + Budget) | Deny list đang so chuỗi thô, nên `sh -c "git push"`, `git -c k=v push`, `rm -fr` lọt qua → cần phân tích lệnh; cân nhắc thêm HOME/USERPROFILE vào env nhạy cảm; so khóa env không phân biệt hoa thường; budget dùng `costUsd` mới nhất; timeout hỏi 120 s |
| 20 (RpcServer) | `migrate()` đọc `user_version` trước khi có khóa → hai tiến trình (`serve` + `run-once`) mở cùng DB có thể chạy migration hai lần; tuần tự hóa qua `core.lock` hoặc cho migration chạy an toàn với `BEGIN IMMEDIATE` |
| 24 (Codex) | `@zed-industries/codex-acp` đã bị đánh dấu ngừng phát triển → cân nhắc chuyển sang `@agentclientprotocol/codex-acp` (ghim đúng phiên bản, kiểm tra lại binary win32) |
| P2 (web UI) | ajv `compile()` dùng `new Function` → bị CSP của webview chặn; cần validator sinh sẵn (standalone) hoặc entry chỉ chứa type |
| SEA | Adapter ACP trong SEA hiện chỉ dò theo PATH; phương án production (codex-acp đi kèm dạng binary, claude-agent-acp nhúng vào core sau một subcommand ẩn) ghi trong `decisions.md`, chưa làm |

## 8. Cổng G1 (đích của P1)

Trên repo mẫu cố định, `orchestra run "…"` đi trọn vòng: Claude lập kế hoạch → Claude và Codex làm song song ít nhất 2 subtask → review chéo (có ít nhất 1 vòng sửa) → gộp → verify xanh → `keep_branch`. Lặp lại cùng task đó từ Claude Code CLI qua `orchestra-mcp`. Repo chính không bị đổi ngoài các nhánh `orchestra/*`.

**Dừng lại hỏi người dùng khi:** đạt G1 (báo bằng chứng: lệnh, output chính, commit); cần chạy agent thật tốn đáng kể; cần cài phần mềm hệ thống; hoặc một lựa chọn nền tảng của đặc tả tỏ ra không khả thi. Không push, không tạo remote nếu chưa được yêu cầu.

## 9. Lệnh hay dùng

```bash
pnpm typecheck && pnpm lint && pnpm test           # cổng chất lượng mỗi task
pnpm core version                                   # chạy CLI không cần build
# chạy lại G0 với Claude thật (repo tạm, home ngắn):
ORCHESTRA_HOME=C:/Users/kuon/AppData/Local/Temp/og0 node packages/core/src/cli/main.ts \
  run-once --repo <repo tạm> --agent claude --timeout-sec 300 --prompt "…"
pnpm build:sea && ./dist/sea/orchestra-core.exe version
```

## 10. Nợ kỹ thuật

Khoảng 40 lỗi nhỏ, ghi theo task trong `docs/review-log-p0.md` (dòng `minor (deferred)`). Đáng làm sớm nhất:
- `ROLLBACK` che mất lỗi gốc (`store/db.ts`).
- `GitCli` thừa hưởng `GIT_DIR`/`GIT_WORK_TREE` từ env.
- `taskkill` nên gọi bằng đường dẫn tuyệt đối.
- Đường dẫn UNC gây kết nối SMB trước khi bị chặn.
- Giới hạn kích thước `fs/read_text_file` và `outputByteLimit`.
- `git worktree add -b` thất bại vẫn để lại nhánh.

Lần review cuối toàn nhánh (sau G1) phải xem lại danh sách này.
