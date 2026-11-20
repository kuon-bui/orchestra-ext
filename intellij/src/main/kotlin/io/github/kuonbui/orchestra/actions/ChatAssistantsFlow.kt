package io.github.kuonbui.orchestra.actions

import io.github.kuonbui.orchestra.core.CoreRpcException
import io.github.kuonbui.orchestra.core.olderCoreNotice
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A chat assistant the user can pick (the core's `ChatHostId`). */
data class ChatHostChoice(val id: String, val label: String, val detail: String, val preselected: Boolean)

/** The IDE side of "Connect/Disconnect Chat Assistants": pick hosts, show diffs, confirm, report. */
interface ChatAssistantsUi {
    /** The ids picked, or null when cancelled. */
    suspend fun pickHosts(choices: List<ChatHostChoice>, disconnect: Boolean): List<String>?

    suspend fun showDiff(path: String, before: String, after: String)

    suspend fun confirm(message: String, detail: String): Boolean

    suspend fun info(message: String)

    suspend fun error(message: String)
}

/** Preselected from IntelliJ (spec §5.2): Claude Code, Codex, Copilot in JetBrains IDEs. */
private val JETBRAINS_HOSTS = setOf("claude-code", "codex", "copilot-jetbrains")

private val HOSTS = listOf(
    Triple("claude-code", "Claude Code", ".mcp.json and CLAUDE.md"),
    Triple("codex", "Codex", "AGENTS.md (instructions only)"),
    Triple("copilot-vscode", "GitHub Copilot in VS Code", ".github/copilot-instructions.md"),
    Triple("copilot-jetbrains", "GitHub Copilot in JetBrains IDEs", ".mcp.json and .github/copilot-instructions.md"),
)

/**
 * The same flow as VS Code's chat-hosts command: pick hosts, `chatHosts.preview`, one diff per changed file, confirm
 * (with a PATH warning when the shim directory is not on PATH), then `chatHosts.apply` with the preview's hashes, so a
 * file edited in between is refused by the core. MethodNotFound from an older core shows the older-core notice.
 */
class ChatAssistantsFlow(
    private val call: suspend (method: String, params: JsonObject) -> JsonElement,
    private val coreVersion: () -> String?,
    private val pluginVersion: String,
    private val ui: ChatAssistantsUi,
) {
    suspend fun run(disconnect: Boolean) {
        val verb = if (disconnect) "disconnect" else "connect"
        try {
            val choices = HOSTS.map { (id, label, detail) -> ChatHostChoice(id, label, detail, id in JETBRAINS_HOSTS) }
            val hosts = ui.pickHosts(choices, disconnect).orEmpty()
            if (hosts.isEmpty()) return
            val base = buildJsonObject {
                put("scope", "project")
                put("hosts", JsonArray(hosts.map(::JsonPrimitive)))
                put("disconnect", disconnect)
            }
            val preview = call("chatHosts.preview", base) as JsonObject
            val files = (preview["files"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
            val changed = files.filter { (it["changed"] as? JsonPrimitive)?.booleanOrNull == true }
            if (changed.isEmpty()) {
                ui.info(
                    if (disconnect) {
                        "Orchestra: Nothing to remove, these chat assistants are not set up in this repository."
                    } else {
                        "Orchestra: Chat assistant files are already up to date."
                    },
                )
                return
            }
            for (file in changed) ui.showDiff(file.text("path"), file.text("before"), file.text("after"))

            val shim = preview["shim"] as? JsonObject
            val shimPath = shim?.text("path").orEmpty()
            val onPath = (shim?.get("onPath") as? JsonPrimitive)?.booleanOrNull ?: true
            val detail = buildList {
                add("Files: ${changed.joinToString(", ") { it.text("path") }}")
                if (!disconnect && !onPath) add("Add ${parentOf(shimPath)} to PATH so assistants can start \"orchestra\".")
            }.joinToString("\n\n")
            val message = if (disconnect) {
                "Orchestra will remove itself from ${changed.size} file(s)."
            } else {
                "Orchestra will update ${changed.size} file(s) for the selected chat assistants."
            }
            if (!ui.confirm(message, detail)) return

            val expected = buildJsonArray {
                for (f in files) add(buildJsonObject { put("path", f.text("path")); put("beforeHash", f.text("beforeHash")) })
            }
            val result = call("chatHosts.apply", JsonObject(base + ("expected" to expected))) as JsonObject
            val written = (result["written"] as? JsonArray).orEmpty().map { (it as JsonPrimitive).content }
            val appliedShim = result["shim"] as? JsonObject
            val note = when {
                appliedShim?.text("status") == "locked" -> " The orchestra command is in use; it will be updated next time."
                appliedShim != null && (appliedShim["onPath"] as? JsonPrimitive)?.booleanOrNull == false ->
                    " Add ${parentOf(appliedShim.text("path"))} to PATH so assistants can start \"orchestra\"."
                else -> ""
            }
            val state = if (disconnect) "Disconnected" else "Connected"
            ui.info("Orchestra: $state (${written.joinToString(", ").ifEmpty { "no files changed" }}).$note")
        } catch (e: Exception) {
            ui.error("Orchestra: Failed to $verb chat assistants: ${errorText(e)}")
        }
    }

    private fun errorText(e: Exception): String {
        val version = coreVersion()
        if (e is CoreRpcException && e.code == -32601 && !version.isNullOrEmpty()) {
            return olderCoreNotice(version, pluginVersion) ?: "Orchestra core v$version does not support this command."
        }
        return e.message ?: e.toString()
    }
}

private fun JsonObject.text(key: String): String = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()

private fun JsonArray?.orEmpty(): List<JsonElement> = this ?: emptyList()

/** Directory of a shim path written with either separator. */
private fun parentOf(path: String): String = path.substring(0, maxOf(path.lastIndexOf('/'), path.lastIndexOf('\\')).coerceAtLeast(0))
