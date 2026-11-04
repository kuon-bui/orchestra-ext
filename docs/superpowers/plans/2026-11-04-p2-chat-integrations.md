# P2.3: VS Code Chat Integrations & MCP Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the missing P2 chat features from `docs/spec.md` §11 and `docs/handover-p2.md` §3.3:
1. `registerMcpServerDefinitionProvider` for VS Code Copilot language model tools.
2. `/watch <taskId>` command in `@orchestra` chat participant to stream task progress with link to board.
3. Interactive confirmation/diff preview in `orchestra.connectChatHosts` command before writing configuration files.

**Architecture:**
- `McpProvider`: In `packages/vscode/src/mcp-provider.ts`, implement `vscode.McpServerDefinitionProvider` returning an `McpStdioServerDefinition` pointing to the Orchestra CLI shim / core binary running `mcp --repo <workspace>`. Register with `vscode.lm.registerMcpServerDefinitionProvider` using feature detection so Antigravity IDE and non-Copilot environments degrade gracefully without error.
- `/watch` in `CopilotParticipant`: In `packages/vscode/src/copilot-participant.ts`, handle `/watch <taskId>` by polling or subscribing to task events, streaming state transitions and active runs in Markdown, respecting cancellation tokens, with a 10-minute ceiling and `command:orchestra.openBoard` link.
- Interactive `connectChatHosts`: In `packages/vscode/src/chat-hosts.ts`, generate diff previews of proposed modifications to `.mcp.json` and guidance docs (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`) and confirm with the user before saving.

**Tech Stack:** TypeScript, VS Code API (`^1.90.0`), Vitest, `@orchestra/protocol`.

**Spec:** `docs/spec.md` §11 ("Kênh chat qua Claude Code, Codex và Copilot", "Lệnh 'Kết nối với trợ lý chat'"), `docs/handover-p2.md` §3.3.

## Global Constraints

- Strict typing, `pnpm typecheck && pnpm lint && pnpm test` must pass cleanly.
- Feature detection: Never call `vscode.lm` or `vscode.chat` without verifying the API namespace and function exist at runtime.
- Never write destructive file changes without `.bak` backups or user confirmation.

---

### Task 1: VS Code MCP Server Definition Provider (`mcp-provider.ts`)

**Files:**
- Create: `packages/vscode/src/mcp-provider.ts`
- Test: `packages/vscode/test/mcp-provider.test.ts`
- Modify: `packages/vscode/src/extension.ts`

- [ ] **Step 1: Write failing tests for McpProvider**
  - Verify graceful degradation when `vscode.lm` is undefined.
  - Verify registration and return of `McpStdioServerDefinition` pointing to shim when `vscode.lm.registerMcpServerDefinitionProvider` is present.

- [ ] **Step 2: Run test to verify failure**
  Run: `npx vitest run packages/vscode/test/mcp-provider.test.ts`

- [ ] **Step 3: Implement `mcp-provider.ts` and register in `extension.ts`**
  Implement `registerMcpDefinitionProvider({ vscode, workspaceRoot })`.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/mcp-provider.test.ts`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/mcp-provider.ts packages/vscode/test/mcp-provider.test.ts packages/vscode/src/extension.ts
  git commit -m "feat(vscode): add McpServerDefinitionProvider for Copilot LM tools"
  ```

---

### Task 2: Implement `/watch` in Copilot Chat Participant

**Files:**
- Modify: `packages/vscode/src/copilot-participant.ts`
- Modify: `packages/vscode/package.json`
- Test: `packages/vscode/test/copilot-participant.test.ts`

- [ ] **Step 1: Write failing tests for `/watch` command**
  - Verify `/watch <taskId>` reports task status, streams progress, and provides link to board.
  - Verify `/watch` without taskId asks for task ID.
  - Verify `/watch` respects cancellation token.

- [ ] **Step 2: Run test to verify failure**
  Run: `npx vitest run packages/vscode/test/copilot-participant.test.ts`

- [ ] **Step 3: Implement `/watch` command handling**
  In `packages/vscode/src/copilot-participant.ts`:
  - Handle `cmd === 'watch'`.
  - Add `/watch` to `contributes.chatParticipants[0].commands` in `package.json`.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/copilot-participant.test.ts`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/copilot-participant.ts packages/vscode/package.json packages/vscode/test/copilot-participant.test.ts
  git commit -m "feat(vscode): add /watch command to Copilot chat participant"
  ```

---

### Task 3: Interactive Diff Preview in `connectChatHosts`

**Files:**
- Modify: `packages/vscode/src/chat-hosts.ts`
- Modify: `packages/vscode/src/extension.ts`
- Test: `packages/vscode/test/chat-hosts.test.ts`

- [ ] **Step 1: Write failing tests for preview and confirmation**
  - Verify `previewConnectChatHosts` returns list of files and diffs.
  - Verify `connectChatHosts` with prompt confirms before saving.

- [ ] **Step 2: Run test to verify failure**
  Run: `npx vitest run packages/vscode/test/chat-hosts.test.ts`

- [ ] **Step 3: Implement preview and confirmation**
  In `packages/vscode/src/chat-hosts.ts` and `extension.ts`:
  - Provide `previewConnectChatHosts({ workspaceRoot, shimPath })`.
  - In `orchestra.connectChatHosts` command, prompt user with summary of changed files before writing.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/chat-hosts.test.ts`

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/chat-hosts.ts packages/vscode/src/extension.ts packages/vscode/test/chat-hosts.test.ts
  git commit -m "feat(vscode): add preview and confirmation for connectChatHosts"
  ```

---

### Task 4: Documentation & Verification

**Files:**
- Modify: `docs/handover-p2.md`
- Modify: `docs/decisions.md`

- [ ] **Step 1: Update `docs/handover-p2.md` and `docs/decisions.md`**
  Record resolution of P2 gaps (§3.3 items 1-3).

- [ ] **Step 2: Full verification**
  Run: `pnpm run build:vscode && pnpm typecheck && pnpm lint && pnpm test`

- [ ] **Step 3: Commit**
  ```bash
  git add docs/handover-p2.md docs/decisions.md
  git commit -m "docs: record completion of P2 chat integrations in handover and decisions"
  ```
