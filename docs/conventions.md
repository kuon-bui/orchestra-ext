# Orchestra — Global Constraints (binding for every task)

Authority order: `docs/spec.md` (the design spec) > `docs/plan.md` > this file's defaults.
When something is ambiguous, pick the simplest option consistent with the spec and add one line to `docs/decisions.md` (`- <decision> — <why>`).

## Toolchain
- Node.js `>=24` (dev machine runs Node 25, Windows 11, Git Bash). pnpm workspaces (`pnpm@11`). git `>=2.38` (needs `git merge-tree --write-tree`).
- TypeScript, ESM only (`"type": "module"`). **No build step in development**: Node runs `.ts` directly via type stripping. Therefore:
  - `tsconfig.base.json` sets `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`, `"allowImportingTsExtensions": true`, `"rewriteRelativeImportExtensions": true`, `"module": "NodeNext"`, `"target": "ES2023"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noEmit": true`.
  - No `enum`, no `namespace`, no constructor parameter properties. Use string-literal unions and `as const` objects.
  - Relative imports use the `.ts` extension (`import { x } from './x.ts'`). Type-only imports use `import type`.
  - Internal packages expose source directly: `"exports": { ".": "./src/index.ts" }`. Cross-package imports go through the package name (`@orchestra/protocol`), never relative paths across packages.
- Tests: Vitest (root `vitest.config.ts` with `test.projects`). `pnpm test` at root runs all. Tests live next to code as `*.test.ts` or under `test/`.
- Lint/format: ESLint flat config + `typescript-eslint` (recommended), Prettier (`singleQuote`, `printWidth: 110`, `trailingComma: all`).
- Root scripts: `pnpm typecheck` (`tsc -b` or per-package `tsc --noEmit`), `pnpm test`, `pnpm lint`. **A task is done only when all three pass.**
- Pin dependency versions exactly (no `^`/`~`) for runtime deps of `core` and `mock-agent`.
- Before using a library API (ACP SDK, MCP SDK, `node:sqlite`, ajv, ws), look up current docs (context7 or the package's README/typings in `node_modules`). Note: the ACP TypeScript SDK deprecated `ClientSideConnection`/`AgentSideConnection` in favour of fluent `client()` / `agent()` APIs — use whatever the pinned version's typings actually export.

## Packages
- `packages/protocol` → `@orchestra/protocol`: shared types, JSON Schemas, validators, error codes. No Node-only APIs (it is also used by the web UI later).
- `packages/core` → `@orchestra/core`: everything else. Layering (may only import downward):
  `rpc | cli | mcp` → `orchestrator` → `policy` → `agents | workspace` → `store | config | util` → `@orchestra/protocol`.
- `packages/mock-agent` → `@orchestra/mock-agent`: scripted ACP agent for tests.
- `e2e/` → end-to-end tests and `e2e/fixtures/sample-repo` template.

## Code style
- Identifiers and code comments in English; user-facing CLI text may be English for now (i18n comes with the web UI). Docs in `docs/` may be Vietnamese.
- Comment density: sparse; comment *why*, not *what*. No banner comments.
- Small modules, one responsibility each, matching the spec's module names (`TaskService`, `RunManager`, `WorkspaceManager`, …).
- Errors that cross the RPC boundary use `OrchestraError` with the codes from spec §9 (`-32001`…`-32007`) defined in `@orchestra/protocol`.
- IDs: ULID (`ulid` package) everywhere the spec says ID.
- Time: store epoch milliseconds (`Date.now()`); inject a `clock` where tests need determinism.
- Never `console.log` in library code; use the core logger (`packages/core/src/util/log.ts`, JSON lines) once it exists.

## Filesystem & platform rules (Windows is a first-class target)
- Data root: `process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra')`. Tests ALWAYS set `ORCHESTRA_HOME` to a temp dir; no test may touch the real home directory.
- Per-repo data dir: `<root>/repos/<sha256(absolute repo path, normalised)>/` (normalise: `realpath`, forward slashes, lower-case drive letter on Windows).
- Create data dirs with mode `0o700`, secret files (`core.lock`) with `0o600` (on Windows modes are best-effort; do not fail).
- Always spawn child processes with an argument array (`spawn(cmd, args, { shell: false })`); on Windows resolve `.cmd`/`.exe` shims explicitly (e.g. via `cross-spawn` or a small `which` helper) rather than enabling `shell: true`.
- Kill a process tree: POSIX → `process.kill(-pid)` on a detached process group; Windows → `taskkill /PID <pid> /T /F`.
- Paths handed to agents are absolute. Compare paths after `realpath` + case-normalisation on Windows.
- Tests that create git repos use a temp dir, set `user.name`/`user.email` locally, and `core.autocrlf=false`.

## Testing rules
- TDD for logic modules (state machine, validators, scheduler, permission rules, git operations).
- No test may call a real agent or the network. Real-agent checks are manual gates run by the controller.
- Tests must pass on Windows (the dev machine) — no POSIX-only shell commands in tests.

## Git
- Work happens on the current branch. Commits follow Conventional Commits with the task code as scope, e.g. `feat(P2.6): …`, `fix(P2.6): …`, `docs(G2): …`, `chore(P2.5): …`. End commit messages with:
  `Co-Authored-By: <the model that wrote the commit> <noreply@anthropic.com>` (follow your session attribution instruction).
- Push and publish only when the user explicitly asks for that action; never rewrite history.
