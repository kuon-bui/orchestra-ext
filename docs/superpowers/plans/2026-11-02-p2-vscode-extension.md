# P2.2: VS Code & Antigravity IDE Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `packages/vscode` as a production-grade VS Code & Antigravity IDE extension featuring an Activity Bar webview view (`orchestra.board`), core server lifecycle management, `orchestra-git:` virtual diff provider, status bar indicator, chat host connector (`orchestra.connectChatHosts`), and optional Copilot `@orchestra` chat participant.

**Architecture:**
- `CoreManager`: Manages background `orchestra-core serve` process per workspace, communicates over WebSocket RPC with `clientName: 'vscode'` and `clientKind: 'ide'`.
- `BoardViewProvider`: `vscode.WebviewViewProvider` rendering `packages/web-ui/dist` with strict CSP, bridging webview messages to core RPC and executing `ide.*` commands (`openFile`, `openDiff`, `notify`, `getContext`).
- `OrchestraGitContentProvider`: `vscode.TextDocumentContentProvider` for scheme `orchestra-git:`, fetching historical file blobs from core (`file.readAtRef`) to power native editor diffs (`vscode.diff`).
- `StatusBarController`: Displays running agent counts in status bar and provides one-click navigation to board.
- `ChatHostsConnector`: Installs platform CLI shim (`%LOCALAPPDATA%\Orchestra\bin\orchestra.cmd` or `~/.orchestra/bin/orchestra`), configures Claude Code/Codex MCP configs, and injects agent guidelines.
- `CopilotChatParticipant`: Gracefully probes for `vscode.chat.createChatParticipant` (safe on Antigravity and open-source forks) to provide `/new`, `/status`, `/watch`, `/plan`, `/review`.

**Tech Stack:** TypeScript, VS Code API (`^1.90.0`), esbuild, Vitest, `@orchestra/protocol`.

**Spec:** `docs/spec.md` §10 ("IDE clients", "Extension VS Code và Antigravity IDE") and §11 ("Kênh chat qua Claude Code, Codex và Copilot", "Lệnh 'Kết nối với trợ lý chat'").

## Global Constraints

- Use only stable VS Code APIs (`engines.vscode: "^1.90.0"`), strictly no proprietary Microsoft proposed APIs so extension runs flawlessly on Antigravity IDE and Code - OSS forks.
- Strict Content Security Policy on Webview: scripts and styles restricted to extension directory with unique request nonces.
- Layering: `packages/vscode` imports `@orchestra/protocol` and interfaces with core binary over WebSocket JSON-RPC or stdio.
- All 3 gates pass: `pnpm typecheck && pnpm test && pnpm lint`.

## Review Focus

1. Antigravity IDE & Open-source fork compatibility: verify that feature detection guards around `vscode.chat` and any proprietary APIs prevent crashes on platforms lacking Copilot chat APIs.
2. Webview Content Security Policy: ensure `Content-Security-Policy` header in webview HTML forbids inline scripts and remote resources while allowing local bundled assets.
3. Virtual Diff Provider errors: if `file.readAtRef` fails (e.g. file was added or deleted), `provideTextDocumentContent` must return empty string or clean fallback rather than breaking the diff editor.
4. Core lifecycle & orphan cleanup: when VS Code window closes or workspace changes, core client disconnects cleanly without leaving orphaned connections or broken status bar items.
5. CLI Shim and Chat Config injection: `orchestra.connectChatHosts` must preserve existing file contents, creating backups or diffs, and encapsulate guidelines strictly between `<!-- orchestra:begin -->` and `<!-- orchestra:end -->`.

---

### Task 1: Package Scaffold & Mock VS Code Harness

**Files:**
- Create: `packages/vscode/package.json`
- Create: `packages/vscode/tsconfig.json`
- Create: `packages/vscode/test/helpers/mock-vscode.ts`
- Modify: `pnpm-workspace.yaml`
- Modify: `tsconfig.json`
- Test: `packages/vscode/test/mock-vscode.test.ts`

**Interfaces:**
- Consumes: `@orchestra/protocol`
- Produces: `mock-vscode.ts` test environment simulating `vscode.window`, `vscode.workspace`, `vscode.commands`, `vscode.Uri`, `vscode.EventEmitter`.

- [ ] **Step 1: Write failing test for mock-vscode harness**
  Verify mock VS Code window, commands, and URI handling.

- [ ] **Step 2: Run test to verify failure**
  Run: `npx vitest run packages/vscode/test/mock-vscode.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement package scaffold and mock harness**
  Create `packages/vscode/package.json` with extension manifest contributes (`orchestra.board`, commands, viewsContainer).

- [ ] **Step 4: Run test to verify it passes**
  Run: `npx vitest run packages/vscode/test/mock-vscode.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/ pnpm-workspace.yaml tsconfig.json pnpm-lock.yaml
  git commit -m "feat(vscode): scaffold extension package and mock VS Code harness"
  ```

---

### Task 2: Core Connection Manager & Diff Content Provider

**Files:**
- Create: `packages/vscode/src/core-manager.ts`
- Create: `packages/vscode/src/diff-provider.ts`
- Test: `packages/vscode/test/core-manager.test.ts`
- Test: `packages/vscode/test/diff-provider.test.ts`

**Interfaces:**
- Consumes: `RpcClient`, `readCoreLock` concepts from `@orchestra/protocol` and local WebSocket
- Produces:
  - `CoreManager`: connects to core via WebSocket RPC, handles reconnection and `ui.reveal_requested` events.
  - `OrchestraGitContentProvider`: implements `vscode.TextDocumentContentProvider` for scheme `orchestra-git:`.

- [ ] **Step 1: Write failing tests for CoreManager and DiffContentProvider**
  - CoreManager connects via port/token, emits events, and handles disconnect.
  - OrchestraGitContentProvider parses `orchestra-git://ref/path` and calls `file.readAtRef`.

- [ ] **Step 2: Run tests to verify failures**
  Run: `npx vitest run packages/vscode/test/core-manager.test.ts packages/vscode/test/diff-provider.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement CoreManager and OrchestraGitContentProvider**
  Implement WebSocket connection management, token authentication, and URI content resolution.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/core-manager.test.ts packages/vscode/test/diff-provider.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/ packages/vscode/test/
  git commit -m "feat(vscode): implement core connection manager and orchestra-git diff provider"
  ```

---

### Task 3: Board Webview View Provider & HostBridge Bridge

**Files:**
- Create: `packages/vscode/src/board-provider.ts`
- Test: `packages/vscode/test/board-provider.test.ts`

**Interfaces:**
- Consumes: `CoreManager`, `packages/web-ui/dist` assets
- Produces: `BoardViewProvider` implementing `vscode.WebviewViewProvider` with full `ide.*` command handling and RPC message forwarding.

- [ ] **Step 1: Write failing test for BoardViewProvider**
  Test webview HTML generation with CSP nonces, RPC proxying, and `ide.openFile` / `ide.openDiff` execution.

- [ ] **Step 2: Run test to verify failure**
  Run: `npx vitest run packages/vscode/test/board-provider.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement BoardViewProvider**
  Implement CSP compliant HTML loading and bi-directional message routing.

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/board-provider.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/board-provider.ts packages/vscode/test/board-provider.test.ts
  git commit -m "feat(vscode): implement board webview view provider with ide commands and secure CSP"
  ```

---

### Task 4: Status Bar, Chat Hosts Connector & Copilot Participant

**Files:**
- Create: `packages/vscode/src/status-bar.ts`
- Create: `packages/vscode/src/chat-hosts.ts`
- Create: `packages/vscode/src/copilot-participant.ts`
- Test: `packages/vscode/test/status-bar.test.ts`
- Test: `packages/vscode/test/chat-hosts.test.ts`
- Test: `packages/vscode/test/copilot-participant.test.ts`

**Interfaces:**
- Consumes: Core events (`run.started`, `run.ended`), platform filesystem
- Produces:
  - `StatusBarController`: updates running agent counts.
  - `ChatHostsConnector`: installs CLI shim and registers Claude Code / Codex MCP configurations.
  - `registerCopilotParticipant`: optional `@orchestra` participant.

- [ ] **Step 1: Write failing tests**
  - StatusBarController reflects active runs.
  - ChatHostsConnector installs shim and injects `<!-- orchestra:begin -->` blocks safely.
  - Copilot participant gracefully degrades if `vscode.chat` is unavailable.

- [ ] **Step 2: Run tests to verify failure**
  Run: `npx vitest run packages/vscode/test/status-bar.test.ts packages/vscode/test/chat-hosts.test.ts packages/vscode/test/copilot-participant.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement Status Bar, Chat Hosts Connector & Copilot Participant**

- [ ] **Step 4: Run tests to verify they pass**
  Run: `npx vitest run packages/vscode/test/status-bar.test.ts packages/vscode/test/chat-hosts.test.ts packages/vscode/test/copilot-participant.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/vscode/src/ packages/vscode/test/
  git commit -m "feat(vscode): add status bar, chat hosts connector, and copilot participant"
  ```

---

### Task 5: Extension Entry Point & Build Verification

**Files:**
- Create: `packages/vscode/src/extension.ts`
- Create: `packages/vscode/esbuild.js`
- Modify: `package.json`
- Modify: `docs/handover-p1r.md`
- Test: `packages/vscode/test/extension.test.ts`

- [ ] **Step 1: Write failing test for extension activation**
  Test that `activate` registers view providers, commands, diff provider, and status bar.

- [ ] **Step 2: Implement extension.ts and esbuild bundling script**
  Bundle extension to `packages/vscode/dist/extension.js`.

- [ ] **Step 3: Run full verification suite**
  Run: `pnpm typecheck && pnpm lint && pnpm test`

- [ ] **Step 4: Commit**
  ```bash
  git add packages/vscode/ package.json docs/handover-p1r.md
  git commit -m "feat(vscode): complete extension activation and build packaging"
  ```
