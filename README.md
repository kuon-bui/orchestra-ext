# Orchestra

A local orchestrator that lets several coding agents (Claude Code, and other ACP agents such as 9router or Codex)
plan, implement and cross-review a task, each working in its own git worktree. Design: [docs/spec.md](docs/spec.md).

Use it from the command line (`orchestra run`, `orchestra decide`, …), from a chat assistant through its MCP server, or
from the **VS Code / Antigravity IDE extension**, which ships the core and shows a board for tasks, plans, permission
requests and reviews. Extension guide (in Vietnamese): [docs/usage-vscode.md](docs/usage-vscode.md). Marketplace text:
[packages/vscode/README.md](packages/vscode/README.md).

## Development

Requires Node >= 24 and pnpm 11. There is no build step for the core: Node runs the TypeScript sources directly.
Building the single-executable core (and so the VSIX) needs Node 25.9, which has `node --build-sea`.

```
pnpm install
pnpm typecheck      # tsc -b
pnpm lint           # eslint
pnpm test           # vitest (all packages)
pnpm format         # prettier --write
pnpm core           # run the core CLI
pnpm run build:web  # build the board (web-ui)
pnpm run package:vsix   # web-ui + SEA core + extension -> dist/vsix/orchestra-<version>-<platform>.vsix
```

Packages:

| Package | What it is |
|---|---|
| `packages/protocol` | Types, JSON schemas and validators shared by everything |
| `packages/core` | The orchestrator: CLI, RPC server, agents, scheduler, git worktrees, MCP server |
| `packages/web-ui` | The board (React), used by the IDE webview |
| `packages/vscode` | The VS Code / Antigravity IDE extension |
| `packages/mock-agent` | A scripted ACP agent for tests |
| `e2e` | End-to-end tests and release checks |

## License

MIT. See [LICENSE](LICENSE).
