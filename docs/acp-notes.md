# ACP facts verified by the controller (2026-10-26)

- SDK: `@agentclientprotocol/sdk@2.0.2` (pin exactly). Default entry `@agentclientprotocol/sdk` = **ACP v1 stable**. Do NOT use `/unstable` or `/experimental/v2`.
  Peer dependency: `zod` (`^3.25.76 || ^4.0.0`) — add `zod` (exact pin, 4.x) next to it.
- API style (README): fluent, not the deprecated `ClientSideConnection`/`AgentSideConnection`.
  - Client: `client({ name })`, register client-side handlers with `.onRequest(methods.client.…, handler)` / `.onNotification(…)`, then `connectWith(stream, async (ctx) => { … ctx.request(methods.agent.session.new, params) … })`.
  - Agent: `agent({ name })`, `.onRequest(methods.agent.initialize, handler)` etc., then `.connect(stream)`.
  - Streams: `ndJsonStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>)`; convert Node streams with `Writable.toWeb` / `Readable.toWeb`.
  - Exports also: `methods`, `AGENT_METHODS`, `CLIENT_METHODS`, `PROTOCOL_VERSION`, `RequestError`, all v1 schema types.
  - Read the typings in `node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.d.ts` and the schema types `dist/v1/schema/types.gen.d.ts` — they are the truth; the README examples live at github.com/agentclientprotocol/typescript-sdk/tree/main/src/examples.
- v1 `session/update` kinds (`sessionUpdate` discriminator): `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk`, `tool_call`, `tool_call_update`, `plan`, `usage_update` (type `UsageUpdate`, includes `Cost`), `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `notice`, `compaction_update`, `compaction_summary_chunk`. Map the ones in our `AgentEvent`; ignore the rest (log them to the transcript only).
- Real adapters (pin exactly, dependencies of `@orchestra/core`):
  - `@agentclientprotocol/claude-agent-acp@0.95.0`, bin `claude-agent-acp` (Node script; bundles `@anthropic-ai/claude-agent-sdk`, so no `claude` CLI on PATH is needed; auth comes from the user's existing Claude Code login).
  - `@zed-industries/codex-acp@0.16.0`, bin `codex-acp` (JS launcher + per-platform native optionalDependencies; auth from `~/.codex`).
- Dev machine: neither `claude` nor `codex` CLI is on PATH; `~/.claude/.credentials.json` and `~/.codex/` exist.
