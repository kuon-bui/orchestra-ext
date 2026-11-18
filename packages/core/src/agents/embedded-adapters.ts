/**
 * ACP adapters that run inside the core process (`orchestra-core adapter <name>`), so the single
 * executable needs neither Node nor `node_modules` for them. Each entry is imported, not spawned: it
 * serves ACP on this process's stdio and keeps it alive until stdin closes.
 *
 * From source the import resolves to core's pinned `node_modules` copy; `scripts/build-sea.mjs` bundles
 * that same copy into the binary as a lazily evaluated part of the core bundle (a SEA cannot `import()`
 * a file from disk). `codex-acp` is not here: see docs/decisions.md (P2.15).
 */
export const EMBEDDED_ADAPTERS: Record<string, () => Promise<unknown>> = {
  'claude-agent-acp': () => import('@agentclientprotocol/claude-agent-acp/dist/index.js'),
};
