# Task 25: orchestra-mcp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `orchestra-core mcp` subcommand and stdio MCP server exposing 11 tools to AI chat assistants (Claude Code, Codex, Copilot) with exact spec schemas, read-only annotations, and RPC integration.

**Architecture:** Build a dedicated `packages/core/src/mcp/` module using `@modelcontextprotocol/sdk`. The MCP server connects to the Orchestra core over local WebSocket JSON-RPC using `connectOrSpawn` with `clientName: "mcp"`, translates MCP tool calls to Orchestra RPC methods, formats concise human-readable responses, and runs over stdio via `orchestra mcp`.

**Tech Stack:** TypeScript, Node.js 24+, `@modelcontextprotocol/sdk` (v1.32.2), Zod, Vitest.

**Spec:** `docs/spec.md` §11 ("Kênh chat qua Claude Code, Codex và Copilot", "Bộ tool MCP") and `docs/plan.md` Task 25 ("P1.15 orchestra-mcp").

## Global Constraints

- Runtime dependency `@modelcontextprotocol/sdk` exactly pinned in `packages/core/package.json`.
- Layering rule: `mcp` may only import from `rpc`, `orchestrator`, `policy`, `agents`, `workspace`, `store`, `config`, `util`, and `@orchestra/protocol`.
- ESM with explicit `.ts` extensions for relative imports (`import ... from './server.ts'`).
- Windows-first path handling: normalize paths, handle drive letters, no POSIX-only commands.
- `orchestra_decide` input schema strictly forbids `merge` (only `keep_branch | request_changes | reject`).
- Tool annotations: `readOnlyHint: true` on read-only tools; `readOnlyHint: false` on mutating tools.
- Verification gate: `pnpm typecheck && pnpm test && pnpm lint` must pass cleanly.

## Review Focus

1. `orchestra_decide` receives `decision: "merge"`: Zod schema must reject the call before any RPC request is issued.
2. `orchestra_open_in_board` when no IDE client connected: catch `ErrorCodes.NoIdeClient` (-32007) and return friendly guidance to open IDE rather than throwing an unhandled RPC error.
3. `orchestra_get_status`, `orchestra_get_plan`, `orchestra_get_review` called on empty/incomplete tasks: handle missing plans, reviews, or runs gracefully with informative text instead of crashes.
4. Core connection failure or unreachable core: report a clean error message instructing the user or assistant on how to start core or verify repository path.
5. Tool input parameter validation & conversion: ensure numeric parameters (e.g. `version`, `baseVersion`, `limit`) and enum values are strictly validated by Zod schemas.

---

### Task 1: MCP Server Factory & 11 Tool Definitions

**Files:**
- Create: `packages/core/src/mcp/server.ts`
- Create: `packages/core/src/mcp/formatters.ts`
- Test: `packages/core/src/mcp/server.test.ts`

**Interfaces:**
- Consumes:
  - `connectOrSpawn(repoPath: string, options?: ConnectOrSpawnOptions): Promise<RpcClient>` from `../rpc/client.ts`
  - `ErrorCodes`, `OrchestraError` from `@orchestra/protocol`
  - Types `TaskRecord`, `SubtaskRecord`, `RunRecord`, `ReviewRecord`, `TaskDetail`, `DiffEntry` from `@orchestra/protocol`
- Produces:
  - `createOrchestraMcpServer(options: { repoPath: string; client?: RpcClient }): Promise<McpServer>` in `packages/core/src/mcp/server.ts`
  - Formatters in `packages/core/src/mcp/formatters.ts`: `formatStatusSummary`, `formatPlanSummary`, `formatReviewSummary`, `formatResultSummary`.

- [ ] **Step 1: Write the failing tests for tool registration and schemas**

Create `packages/core/src/mcp/server.test.ts` testing:
1. All 11 tool names are registered on `McpServer`.
2. Tools have expected `readOnlyHint` annotations:
   - `true` for `orchestra_list_tasks`, `orchestra_get_status`, `orchestra_get_plan`, `orchestra_get_review`, `orchestra_get_result`.
   - `false` for `orchestra_create_task`, `orchestra_submit_plan`, `orchestra_approve_plan`, `orchestra_decide`, `orchestra_control`, `orchestra_open_in_board`.
3. `orchestra_decide` input schema rejects `decision: "merge"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/mcp/server.test.ts`
Expected: FAIL (module `server.ts` does not exist).

- [ ] **Step 3: Implement `formatters.ts` and `server.ts`**

- In `packages/core/src/mcp/formatters.ts`:
  - `formatStatusSummary(detail: TaskDetail): string`: task id, title, state, mode, branch, subtasks list (`key`, `state`, `agent`), active runs, total cost in USD.
  - `formatPlanSummary(version: number, plan: PlanV1): string`: version, goal, subtasks summary.
  - `formatReviewSummary(subtaskId: string, review?: ReviewRecord): string`: verdict, feedback/comments, or "No review found".
  - `formatResultSummary(taskId: string, detail: TaskDetail, diffs: DiffEntry[]): string`: changed files, test/verify run status, subtask states.
- In `packages/core/src/mcp/server.ts`:
  - `createOrchestraMcpServer({ repoPath, client })`:
    - Lazily resolves client if not provided via `connectOrSpawn(repoPath, { clientName: 'mcp' })`.
    - Instantiates `McpServer({ name: 'orchestra', version: CORE_VERSION })`.
    - Registers all 11 tools with exact Zod parameter schemas, descriptions, and annotations matching `spec.md` §11:
      1. `orchestra_create_task` (`title`, `description`, `mode`, `scope`, `plannerAgent`)
      2. `orchestra_list_tasks` (`state`, `limit`)
      3. `orchestra_get_status` (`taskId`)
      4. `orchestra_get_plan` (`taskId`)
      5. `orchestra_submit_plan` (`taskId`, `baseVersion`, `plan`)
      6. `orchestra_approve_plan` (`taskId`, `version`)
      7. `orchestra_get_review` (`subtaskId`)
      8. `orchestra_get_result` (`taskId`)
      9. `orchestra_decide` (`taskId`, `decision`, `feedback`) where `decision` is `z.enum(['keep_branch', 'request_changes', 'reject'])`
      10. `orchestra_control` (`taskId`, `action`) where `action` is `z.enum(['pause', 'resume', 'cancel'])`
      11. `orchestra_open_in_board` (`taskId`, `view`) catching `ErrorCodes.NoIdeClient` to return user-friendly message.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/core/src/mcp/server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/mcp/ packages/core/package.json pnpm-lock.yaml
git commit -m "feat(mcp): implement orchestra MCP server and 11 tools"
```

---

### Task 2: Tool Execution Handlers & Edge Cases

**Files:**
- Modify: `packages/core/src/mcp/server.ts`
- Modify: `packages/core/src/mcp/formatters.ts`
- Modify: `packages/core/src/mcp/server.test.ts`

**Interfaces:**
- Consumes: RPC client methods (`task.create`, `task.list`, `task.get`, `plan.update`, `plan.approve`, `review.decide`, `task.pause`, `task.resume`, `task.cancel`, `diff.list`, `ui.reveal`).
- Produces: Tested MCP tool handlers returning text content and structured content.

- [ ] **Step 1: Write tests for tool executions with mock RPC client**

In `packages/core/src/mcp/server.test.ts`, connect an `InMemoryTransport` client and assert:
1. `orchestra_create_task` creates task and returns `taskId` and summary.
2. `orchestra_get_status` returns structured status with task state, subtasks, and total cost.
3. `orchestra_get_plan` returns plan JSON and formatted overview.
4. `orchestra_decide` with `keep_branch` calls `review.decide`.
5. `orchestra_control` with `pause` calls `task.pause`.
6. `orchestra_open_in_board` catches `NoIdeClient` and returns helpful message.
7. RPC errors return `{ isError: true, content: [{ type: 'text', text: ... }] }`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run packages/core/src/mcp/server.test.ts`
Expected: FAIL on unimplemented/incomplete tool handler paths.

- [ ] **Step 3: Implement tool execution handling and error wrapping**

In `packages/core/src/mcp/server.ts`:
- Ensure each tool call wraps RPC client invocations in a standardized helper that catches `OrchestraError` and returns `isError: true` with error description, except for `orchestra_open_in_board` which handles `NoIdeClient` specifically as informative text.
- Attach `structuredContent` to the response where JSON structure is valuable for assistants (e.g. task detail, plan, review, diffs).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/core/src/mcp/server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/mcp/
git commit -m "feat(mcp): complete tool handlers and error handling"
```

---

### Task 3: CLI Subcommand `orchestra mcp` & Stdio Transport

**Files:**
- Create: `packages/core/src/mcp/cli.ts`
- Modify: `packages/core/src/cli/cli.ts`
- Test: `packages/core/src/mcp/cli.test.ts`

**Interfaces:**
- Consumes:
  - `CliIo` from `../cli/io.ts`
  - `createOrchestraMcpServer` from `./server.ts`
  - `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`
- Produces:
  - `runMcp(argv: string[], io: CliIo): Promise<number>` in `packages/core/src/mcp/cli.ts`
  - CLI command `mcp` registered in `runCli` in `packages/core/src/cli/cli.ts`

- [ ] **Step 1: Write failing tests for CLI subcommand**

Create `packages/core/src/mcp/cli.test.ts`:
1. `runMcp(['--help'], io)` prints help text and returns exit code 0.
2. `runMcp(['--repo', 'nonexistent/dir'], io)` reports error and returns exit code 1.
3. `runCli(['mcp', '--help'], io)` routes to `runMcp`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/mcp/cli.test.ts`
Expected: FAIL (module `cli.ts` not found / command `mcp` not handled).

- [ ] **Step 3: Implement `runMcp` and register in `cli.ts`**

- In `packages/core/src/mcp/cli.ts`:
  - Parse `--repo <path>`, `-h`/`--help`.
  - Resolve repository path with `realpathSync.native` (defaulting to git root of current directory or cwd).
  - Instantiate `createOrchestraMcpServer({ repoPath })`.
  - Connect server to `new StdioServerTransport()`.
  - Listen for process termination (`SIGINT`, `SIGTERM`) to cleanly close transport and server.
- In `packages/core/src/cli/cli.ts`:
  - Import `runMcp` from `../mcp/cli.ts`.
  - Add `mcp` subcommand to `USAGE`: `mcp        Start the stdio Model Context Protocol (MCP) server`.
  - Add `case 'mcp': return runMcp(rest, io);`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/core/src/mcp/cli.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/mcp/cli.ts packages/core/src/mcp/cli.test.ts packages/core/src/cli/cli.ts
git commit -m "feat(cli): add orchestra mcp stdio subcommand"
```

---

### Task 4: In-Process Integration Test Suite

**Files:**
- Create: `packages/core/test/mcp-integration.test.ts`

**Interfaces:**
- Consumes:
  - `createOrchestraMcpServer` from `../src/mcp/server.ts`
  - Real `createRpcServer` from `../src/rpc/server.ts` with temporary store and in-process WebSocket connection
  - `@modelcontextprotocol/sdk/client/index.js` and `InMemoryTransport`

- [ ] **Step 1: Write end-to-end integration test**

In `packages/core/test/mcp-integration.test.ts`:
- Set up temporary `ORCHESTRA_HOME` and repository.
- Start an in-process RPC server using `createRpcServer`.
- Connect an `RpcClient` with `clientName: 'mcp'`.
- Pass client to `createOrchestraMcpServer`.
- Connect MCP `Client` using `InMemoryTransport.createLinkedPair()`.
- Test lifecycle through MCP tools:
  1. `client.listTools()`: returns all 11 tools with correct schemas & annotations.
  2. `client.callTool({ name: 'orchestra_create_task', arguments: { title: 'Test Task', description: 'Desc' } })`: returns new task ID.
  3. `client.callTool({ name: 'orchestra_get_status', arguments: { taskId } })`: returns formatted status.
  4. `client.callTool({ name: 'orchestra_open_in_board', arguments: { taskId, view: 'board' } })`: returns `NoIdeClient` message gracefully.
  5. `client.callTool({ name: 'orchestra_control', arguments: { taskId, action: 'cancel' } })`: cancels task.

- [ ] **Step 2: Run integration tests**

Run: `npx vitest run packages/core/test/mcp-integration.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/core/test/mcp-integration.test.ts
git commit -m "test(mcp): add in-process MCP integration suite"
```

---

### Task 5: Documentation & Handover Update

**Files:**
- Create: `docs/usage-mcp.md`
- Modify: `docs/handover-p1r.md`

- [ ] **Step 1: Write `docs/usage-mcp.md`**

Include:
1. Overview of `orchestra mcp` and architecture.
2. Configuration snippet for Claude Code CLI:
   ```bash
   claude mcp add orchestra -- node <path-to-repo>/packages/core/src/cli/main.ts mcp
   ```
3. Configuration snippet for Codex (`~/.codex/config.toml`):
   ```toml
   [mcp_servers.orchestra]
   command = "node"
   args = ["<path-to-repo>/packages/core/src/cli/main.ts", "mcp"]
   ```
4. Instruction block for `CLAUDE.md`, `AGENTS.md`, and `.github/copilot-instructions.md` per spec §11 (`<!-- orchestra:begin --> ... <!-- orchestra:end -->`).
5. Reference table of all 11 tools with parameters, annotations, and sample usage.

- [ ] **Step 2: Update `docs/handover-p1r.md`**

Mark Task 25 as completed under §4.

- [ ] **Step 3: Run full verification suite**

Run: `pnpm typecheck && pnpm lint && pnpm test`
Expected: All 3 pass cleanly.

- [ ] **Step 4: Commit**

```bash
git add docs/usage-mcp.md docs/handover-p1r.md
git commit -m "docs: add usage guide for orchestra mcp and update handover"
```
