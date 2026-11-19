package io.github.kuonbui.orchestra.ui

import io.github.kuonbui.orchestra.core.FrameSink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

class BoardBridgeTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val pushed = CopyOnWriteArrayList<String>()
    private val ideCalls = CopyOnWriteArrayList<Pair<String, JsonObject>>()

    private class FakeSink : FrameSink {
        val frames = CopyOnWriteArrayList<String>()
        var reply: ((String) -> Unit)? = null
        override val isOpen = true

        override fun send(rawFrame: String, onReply: (String) -> Unit) {
            frames += rawFrame
            reply = onReply
        }
    }

    @AfterEach
    fun stop() = scope.cancel()

    private fun bridge(sink: FrameSink?) = BoardBridge(
        scope = scope,
        core = { sink },
        ide = { method, params ->
            ideCalls += method to params
            JsonPrimitive("ok:$method")
        },
        push = { pushed += it },
    )

    private fun waitFor(condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!condition()) {
            check(System.nanoTime() < deadline) { "timed out; pushed=$pushed" }
            Thread.sleep(10)
        }
    }

    private fun parse(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

    @Test
    fun `ide frames are handled locally and never forwarded`() {
        val sink = FakeSink()
        bridge(sink).onPageFrame("""{"jsonrpc":"2.0","id":"ide_1","method":"ide.openFile","params":{"path":"a.ts","line":3}}""")
        waitFor { pushed.isNotEmpty() }
        assertEquals(listOf("ide.openFile"), ideCalls.map { it.first })
        assertEquals(JsonPrimitive(3), ideCalls.single().second["line"])
        assertEquals(emptyList<String>(), sink.frames)
        val reply = parse(pushed.single())
        assertEquals(JsonPrimitive("ide_1"), reply["id"])
        assertEquals(JsonPrimitive("ok:ide.openFile"), reply["result"])
    }

    @Test
    fun `an ide handler failure answers with an error`() {
        val b = BoardBridge(scope, { null }, { _, _ -> error("no editor") }, { pushed += it })
        b.onPageFrame("""{"jsonrpc":"2.0","id":"ide_2","method":"ide.openDiff","params":{}}""")
        waitFor { pushed.isNotEmpty() }
        val error = parse(pushed.single())["error"]!!.jsonObject
        assertEquals("no editor", (error["message"] as JsonPrimitive).content)
    }

    @Test
    fun `core frames are forwarded verbatim`() {
        val sink = FakeSink()
        val raw = """{"jsonrpc":"2.0","id":7,"method":"task.list","params":{"limit":5}}"""
        bridge(sink).onPageFrame(raw)
        waitFor { sink.frames.isNotEmpty() }
        assertEquals(listOf(raw), sink.frames)
        sink.reply!!("""{"jsonrpc":"2.0","id":7,"result":{"items":[]}}""")
        assertEquals(listOf("""{"jsonrpc":"2.0","id":7,"result":{"items":[]}}"""), pushed)
        assertTrue(ideCalls.isEmpty())
    }

    @Test
    fun `request while disconnected gets core not connected error`() {
        bridge(null).onPageFrame("""{"jsonrpc":"2.0","id":9,"method":"task.get","params":{}}""")
        waitFor { pushed.isNotEmpty() }
        val reply = parse(pushed.single())
        assertEquals(JsonPrimitive(9), reply["id"])
        val error = reply["error"]!!.jsonObject
        assertEquals(JsonPrimitive(-32603), error["code"])
        assertEquals(JsonPrimitive("core not connected"), error["message"])
    }

    @Test
    fun `malformed frames are ignored`() {
        val sink = FakeSink()
        bridge(sink).onPageFrame("not json")
        Thread.sleep(50)
        assertTrue(sink.frames.isEmpty() && pushed.isEmpty())
    }

    @Test
    fun `connection and notifications are pushed as frames`() {
        val b = bridge(null)
        b.pushConnection(connected = false, crashed = true, error = "boom")
        b.pushFrame(JsonObject(mapOf("jsonrpc" to JsonPrimitive("2.0"), "method" to JsonPrimitive("event"))))
        assertEquals(
            listOf<JsonElement>(
                Json.parseToJsonElement(
                    """{"jsonrpc":"2.0","method":"connection","params":{"connected":false,"crashed":true,"error":"boom"}}""",
                ),
                Json.parseToJsonElement("""{"jsonrpc":"2.0","method":"event"}"""),
            ),
            pushed.map { Json.parseToJsonElement(it) },
        )
    }
}
