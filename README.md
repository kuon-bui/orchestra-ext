# Orchestra

A local orchestrator that lets several coding agents (Claude Code, Codex) plan, implement and
cross-review a task, each working in its own git worktree. Design: [docs/spec.md](docs/spec.md).

## Development

Requires Node >= 24 and pnpm 11. There is no build step: Node runs the TypeScript sources directly.

```
pnpm install
pnpm typecheck   # tsc -b
pnpm lint        # eslint
pnpm test        # vitest (all packages)
pnpm format      # prettier --write
pnpm core        # run the core CLI
```

Packages: `packages/protocol`, `packages/core`, `packages/mock-agent`, `e2e`.
