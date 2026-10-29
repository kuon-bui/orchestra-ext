# Task 24 (P1.14): Codex via ACP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hoàn thiện và kiểm chứng adapter Codex (`codex-acp`) và Claude (`claude-agent-acp`) qua ACP v1: health check chính xác kèm gợi ý cài đặt/đăng nhập, parser đầy đủ cho các mẫu update/transcript thực tế của cả hai agent, và tài liệu hoá phiên bản đã ghim cùng đánh giá tương thích.

**Architecture:** Giữ nguyên kiến trúc client ACP v1 trên stdio (`AcpAdapter`, `AcpSession`, `UpdateMapper`, `AgentRegistry`). Đóng gói các transcript JSONL chuẩn làm fixture để kiểm tra khả năng phân giải sự kiện (`AgentEvent`) độc lập với việc có binary thật trên máy.

**Tech Stack:** TypeScript strict, Node.js 25, Vitest, `@agentclientprotocol/sdk`, `@zed-industries/codex-acp`, `@agentclientprotocol/claude-agent-acp`.

**Spec:** `docs/spec.md` §5 (Kiến trúc Agent & Role, AcpAdapter, Agent mặc định, Kiểm tra sức khỏe); `docs/plan.md` Task 24; `docs/handover-p1b.md` §6.

## Global Constraints

- Tuân thủ nghiêm ngặt TDD: viết test đỏ trước khi viết code.
- Mỗi task commit riêng với commit message chuẩn conventional commits.
- Giữ nguyên `pnpm typecheck` và `pnpm lint` sạch trước mỗi commit.
- Chạy unit test của package bị ảnh hưởng để kiểm chứng nhanh.
- Không gọi agent thật làm tốn API trong automated test.

## Review Focus

- Khi `codex` hoặc `claude` không cài đặt (lệnh không tồn tại trên PATH / node_modules): `healthCheck()` trả `{ ready: false, installed: false, hint: ... }` đúng với mô tả spec §5.
- Khi agent đã cài đặt nhưng chưa xác thực / từ chối tạo session: trả lỗi `not_authenticated` kèm `hint` hướng dẫn đăng nhập.
- Transcript của Codex (với terminal output, file edits, usage cost) được ánh xạ chính xác sang chuỗi `AgentEvent`.
- Transcript của Claude (với thought chunks, answer chunks, diffs) được ánh xạ chính xác sang `AgentEvent`.
- File fixture transcript JSONL nằm trong thư mục `e2e/fixtures/transcripts/`.

---

### Task 1: Kiểm thử và củng cố Health Check & Auth Error của Codex và Claude

**Files:**
- Modify: `packages/core/src/agents/acp/acp-adapter.ts`
- Test: `packages/core/src/agents/acp/acp-adapter.test.ts`
- Test: `packages/core/src/agents/registry.test.ts`

**Interfaces:**
- Consumes: `AcpAdapter.healthCheck(): Promise<HealthStatus>`, `AcpAdapter.startSession()`
- Produces: `HealthStatus` với `hint` đặc thù của từng agent khi thiếu cài đặt hoặc lỗi khởi tạo; lỗi `OrchestraError(AgentUnavailable, 'not_authenticated')` với `hint` đăng nhập.

- [ ] **Step 1: Write failing test**
  Trong `packages/core/src/agents/registry.test.ts` và `acp-adapter.test.ts`:
  - Kiểm tra `codex` và `claude` builtin config có đúng `hint` cài đặt/đăng nhập.
  - Kiểm tra khi adapter chạy health check với binary lỗi / thoát mã lỗi, trả về `ready: false, installed: true` và `hint` của agent được bảo toàn.
  - Kiểm tra khi `startSession` gặp `AUTH_REQUIRED`, lỗi ném ra mang `hint` của agent.

- [ ] **Step 2: Run test to verify it fails**
  Run: `npx vitest run packages/core/src/agents/acp/acp-adapter.test.ts`
  Expected: FAIL

- [ ] **Step 3: Implement minimal code**
  Trong `packages/core/src/agents/acp/acp-adapter.ts`:
  - Đảm bảo `hint` được truyền từ `options.hint` vào kết quả `healthCheck()` cả khi `installed: false` và `ready: false`.
  - Trong `asUnavailable()` / lỗi `not_authenticated`, đính kèm `hint` từ `this.options.hint`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run packages/core/src/agents`
  Expected: PASS

- [ ] **Step 5: Commit**
  `git add packages/core/src/agents/acp/acp-adapter.ts packages/core/src/agents/acp/acp-adapter.test.ts packages/core/src/agents/registry.test.ts`
  `git commit -m "fix(agents): ensure agent hints attach to health status and auth errors"`

---

### Task 2: Bổ sung Transcript Fixtures và Unit Tests cho UpdateMapper của Codex và Claude

**Files:**
- Create: `e2e/fixtures/transcripts/codex/implement.jsonl`
- Create: `e2e/fixtures/transcripts/claude/plan.jsonl`
- Create: `e2e/fixtures/transcripts/claude/review.jsonl`
- Modify: `packages/core/src/agents/acp/update-mapper.test.ts`

**Interfaces:**
- Consumes: `UpdateMapper.map(update: unknown): AgentEvent[] | null`, `UpdateMapper.finalText`
- Produces: Chuỗi `AgentEvent` hoàn chỉnh từ chuỗi dòng JSON-RPC `session/update` của Codex và Claude.

- [ ] **Step 1: Write transcript fixtures**
  Tạo các file fixture JSONL đại diện cho luồng cập nhật thực tế:
  - `e2e/fixtures/transcripts/codex/implement.jsonl`: gồm tool_call chạy lệnh terminal, tool_call_update kết quả, usage_update với USD cost, agent_message_chunk.
  - `e2e/fixtures/transcripts/claude/plan.jsonl`: gồm agent_thought_chunk, plan update, agent_message_chunk với kế hoạch.
  - `e2e/fixtures/transcripts/claude/review.jsonl`: gồm agent_thought_chunk, tool_call đọc file, file_edit diff, agent_message_chunk nhận xét.

- [ ] **Step 2: Write failing test**
  Trong `packages/core/src/agents/acp/update-mapper.test.ts`:
  - Đọc file JSONL của Codex và đẩy từng dòng vào `UpdateMapper.map()`. Khẳng định thu được đúng chuỗi `AgentEvent` mong đợi (tool_call, usage, message).
  - Đọc file JSONL của Claude và kiểm tra các sự kiện thought, plan, file_edit, final text.

- [ ] **Step 3: Run test to verify it fails**
  Run: `npx vitest run packages/core/src/agents/acp/update-mapper.test.ts`
  Expected: FAIL (nếu thiếu xử lý shape cụ thể hoặc fixture chưa tồn tại)

- [ ] **Step 4: Implement minimal improvements in UpdateMapper (nếu có gap)**
  Cập nhật `packages/core/src/agents/acp/update-mapper.ts` để xử lý mượt mà mọi định dạng có trong transcript.

- [ ] **Step 5: Run test to verify it passes**
  Run: `npx vitest run packages/core/src/agents/acp/update-mapper.test.ts`
  Expected: PASS

- [ ] **Step 6: Commit**
  `git add e2e/fixtures/transcripts packages/core/src/agents/acp/update-mapper.test.ts packages/core/src/agents/acp/update-mapper.ts`
  `git commit -m "test(acp): add codex and claude transcript fixtures and update-mapper coverage"`

---

### Task 3: Đánh giá Adapter, Ghim Phiên bản & Cập nhật Quyết định Kiến trúc

**Files:**
- Modify: `docs/decisions.md`
- Modify: `docs/handover-p1r.md`

**Nội dung:**
- Đánh giá `@zed-industries/codex-acp@0.16.0` vs `@agentclientprotocol/codex-acp@2.3.0`:
  - `@zed-industries/codex-acp@0.16.0` được giữ và ghim: binary độc lập (`codex-acp.CMD`/`codex-acp.exe` trên Windows), chạy nhẹ nhàng, không phụ thuộc vào gói runtime nặng `@openai/codex` (vốn gặp lỗi tải trên một số môi trường win32-x64).
  - `@agentclientprotocol/claude-agent-acp@0.95.0` được giữ và ghim.
  - Ghi nhận đường dẫn thực thi trên Windows: `resolveBundledBin` tìm đúng `node_modules/.bin/codex-acp.cmd`.
- Cập nhật tiến độ hoàn thành Task 24 vào `docs/handover-p1r.md`.

- [ ] **Step 1: Write documentation updates**
  Cập nhật `docs/decisions.md` và `docs/handover-p1r.md`.

- [ ] **Step 2: Verification**
  Run: `pnpm typecheck && pnpm lint`
  Run: `cd packages/core && npx vitest run`
  Expected: All PASS.

- [ ] **Step 3: Commit**
  `git add docs/decisions.md docs/handover-p1r.md`
  `git commit -m "docs: record task 24 codex acp adapter evaluation and decisions"`

---

## Self-Review

1. **Spec coverage:** §5 đòi hỏi adapter Codex, kiểm tra sức khỏe có hint, ánh xạ session/update sang AgentEvent, không dùng `@latest`. Tất cả được bao phủ trong 3 tasks.
2. **Step scan:** Mỗi step có file cụ thể, lệnh chạy, và kết quả mong đợi.
3. **Type consistency:** Sử dụng các types chuẩn từ `@orchestra/protocol` (`HealthStatus`, `AgentEvent`, `AgentConfig`).
4. **Review Focus:** Đã đưa vào test các trường hợp agent thiếu, agent lỗi auth, transcript Codex/Claude.
5. **Proportion:** Ngắn gọn, súc tích, tập trung giải quyết trọn vẹn Task 24.
