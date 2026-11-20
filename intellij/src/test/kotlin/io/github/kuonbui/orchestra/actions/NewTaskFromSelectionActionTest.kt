package io.github.kuonbui.orchestra.actions

import io.github.kuonbui.orchestra.ui.HostFrameQueue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class NewTaskFromSelectionActionTest {
    @Test
    fun `pushes host prefillTask with selection and file-line after the page is ready`() {
        val sent = mutableListOf<String>()
        val queue = HostFrameQueue { sent += it.toString() }
        val description = selectionDescription("src/a.ts", 11, 12, "typescript", "const a = 1;\nconst b = 2;")
        queue.post(prefillFrame(description))
        assertEquals(emptyList<String>(), sent, "nothing goes out before the page sent its first frame")

        queue.pageReady()
        val frame = Json.parseToJsonElement(sent.single()) as JsonObject
        assertEquals(
            Json.parseToJsonElement(
                """{"jsonrpc":"2.0","method":"host.prefillTask","params":{"description":"src/a.ts:12-13\n\n```typescript\nconst a = 1;\nconst b = 2;\n```"}}""",
            ),
            frame,
        )

        // Once the page is up, the next one goes out at once.
        queue.post(prefillFrame("x"))
        assertEquals(2, sent.size)
    }

    @Test
    fun `a new page load holds frames again until it is ready`() {
        val sent = mutableListOf<String>()
        val queue = HostFrameQueue { sent += it.toString() }
        queue.pageReady()
        queue.pageGone()
        queue.post(prefillFrame("a"))
        queue.post(prefillFrame("b"))
        assertEquals(emptyList<String>(), sent)
        queue.pageReady()
        assertEquals(listOf("a", "b"), sent.map { (Json.parseToJsonElement(it) as JsonObject)["params"].toString().substringAfter(":\"").substringBefore("\"") })
    }

    @Test
    fun `without a selection only the file and the cursor line`() {
        assertEquals("src/a.ts:5", selectionDescription("src/a.ts", 4, 4, "typescript", null))
        assertEquals("src/a.ts:5", selectionDescription("src/a.ts", 4, 4, "typescript", ""))
    }
}
