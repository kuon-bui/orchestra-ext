package io.github.kuonbui.orchestra.actions

import io.github.kuonbui.orchestra.core.CoreRpcException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatAssistantsActionsTest {
    private val preview = Json.parseToJsonElement(
        """{"files":[
          {"path":".mcp.json","hosts":["claude-code","copilot-jetbrains"],"before":null,"after":"{}\n","changed":true,"beforeHash":""},
          {"path":"AGENTS.md","hosts":["codex"],"before":"# A\n","after":"# A\n\nblock","changed":true,"beforeHash":"h-agents"},
          {"path":"CLAUDE.md","hosts":["claude-code"],"before":"# C\n","after":"# C\n","changed":false,"beforeHash":"h-claude"}
        ],"shim":{"path":"/home/u/.orchestra/bin/orchestra","onPath":false}}""",
    ).jsonObject

    private class FakeUi(
        val pick: (List<ChatHostChoice>) -> List<String>? = { choices -> choices.filter { it.preselected }.map { it.id } },
        val confirm: Boolean = true,
    ) : ChatAssistantsUi {
        var offered: List<ChatHostChoice> = emptyList()
        val diffs = mutableListOf<Triple<String, String, String>>()
        var confirmText = ""
        val messages = mutableListOf<Pair<String, String>>()

        override suspend fun pickHosts(choices: List<ChatHostChoice>, disconnect: Boolean): List<String>? {
            offered = choices
            return pick(choices)
        }

        override suspend fun showDiff(path: String, before: String, after: String) {
            diffs += Triple(path, before, after)
        }

        override suspend fun confirm(message: String, detail: String): Boolean {
            confirmText = "$message\n$detail"
            return confirm
        }

        override suspend fun info(message: String) {
            messages += "info" to message
        }

        override suspend fun error(message: String) {
            messages += "error" to message
        }
    }

    private class Calls(val fail: (String) -> Throwable? = { null }, val answer: (String) -> JsonElement) {
        val made = mutableListOf<Pair<String, JsonObject>>()

        suspend fun call(method: String, params: JsonObject): JsonElement {
            made += method to params
            fail(method)?.let { throw it }
            return answer(method)
        }
    }

    private fun answer(preview: JsonObject): (String) -> JsonElement = { method ->
        when (method) {
            "chatHosts.preview" -> preview
            "chatHosts.apply" -> Json.parseToJsonElement(
                """{"written":[".mcp.json","AGENTS.md"],"shim":{"path":"/home/u/.orchestra/bin/orchestra","status":"written","onPath":false}}""",
            )
            else -> JsonNull
        }
    }

    @Test
    fun `preselects JetBrains hosts`() = runBlocking {
        val ui = FakeUi()
        val calls = Calls(answer = answer(preview))
        ChatAssistantsFlow(calls::call, { "0.3.0" }, "0.3.0", ui).run(disconnect = false)
        assertEquals(listOf("claude-code", "codex", "copilot-vscode", "copilot-jetbrains"), ui.offered.map { it.id })
        assertEquals(listOf("claude-code", "codex", "copilot-jetbrains"), ui.offered.filter { it.preselected }.map { it.id })
        assertEquals(
            Json.parseToJsonElement("""{"scope":"project","hosts":["claude-code","codex","copilot-jetbrains"],"disconnect":false}"""),
            calls.made.first().second,
        )
    }

    @Test
    fun `applies with preview hashes`() = runBlocking {
        val ui = FakeUi()
        val calls = Calls(answer = answer(preview))
        ChatAssistantsFlow(calls::call, { "0.3.0" }, "0.3.0", ui).run(disconnect = false)
        assertEquals(listOf("chatHosts.preview", "chatHosts.apply"), calls.made.map { it.first })
        assertEquals(
            Json.parseToJsonElement(
                """{"scope":"project","hosts":["claude-code","codex","copilot-jetbrains"],"disconnect":false,
                "expected":[{"path":".mcp.json","beforeHash":""},{"path":"AGENTS.md","beforeHash":"h-agents"},{"path":"CLAUDE.md","beforeHash":"h-claude"}]}""",
            ),
            calls.made[1].second,
        )
        // One diff per changed file; a new file diffs against an empty document.
        assertEquals(listOf(Triple(".mcp.json", "", "{}\n"), Triple("AGENTS.md", "# A\n", "# A\n\nblock")), ui.diffs)
        assertTrue(ui.confirmText.contains("Add /home/u/.orchestra/bin to PATH so assistants can start \"orchestra\""), ui.confirmText)
        assertEquals("info", ui.messages.last().first)
    }

    @Test
    fun `cancel applies nothing`() = runBlocking {
        val calls = Calls(answer = answer(preview))
        ChatAssistantsFlow(calls::call, { "0.3.0" }, "0.3.0", FakeUi(confirm = false)).run(disconnect = false)
        assertEquals(listOf("chatHosts.preview"), calls.made.map { it.first })
    }

    @Test
    fun `disconnect sends disconnect true and never warns about PATH`() = runBlocking {
        val ui = FakeUi()
        val calls = Calls(answer = answer(preview))
        ChatAssistantsFlow(calls::call, { "0.3.0" }, "0.3.0", ui).run(disconnect = true)
        assertEquals(listOf(true, true), calls.made.map { it.second["disconnect"].toString().toBoolean() })
        assertFalse(ui.confirmText.contains("PATH"))
    }

    @Test
    fun `older core shows the notice on MethodNotFound`() = runBlocking {
        val ui = FakeUi()
        val calls = Calls(fail = { CoreRpcException(-32601, "Method not found: $it") }, answer = answer(preview))
        ChatAssistantsFlow(calls::call, { "0.2.0" }, "0.3.0", ui).run(disconnect = false)
        val error = ui.messages.single { it.first == "error" }.second
        assertTrue(error.contains("Orchestra core v0.2.0 is older than this plugin"), error)
    }

    @Test
    fun `nothing to change says so`() = runBlocking {
        val ui = FakeUi()
        val unchanged = Json.parseToJsonElement(
            """{"files":[{"path":"CLAUDE.md","hosts":["claude-code"],"before":"x","after":"x","changed":false,"beforeHash":"h"}],"shim":{"path":"/b/orchestra","onPath":true}}""",
        ).jsonObject
        val calls = Calls(answer = answer(unchanged))
        ChatAssistantsFlow(calls::call, { "0.3.0" }, "0.3.0", ui).run(disconnect = false)
        assertEquals(listOf("chatHosts.preview"), calls.made.map { it.first })
        assertTrue(ui.messages.last().second.contains("up to date"))
    }
}
