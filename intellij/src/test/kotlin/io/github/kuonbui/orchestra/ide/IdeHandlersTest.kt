package io.github.kuonbui.orchestra.ide

import com.intellij.diff.contents.DocumentContent
import com.intellij.diff.requests.DiffRequest
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.testFramework.PlatformTestUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

class IdeHandlersTest : BasePlatformTestCase() {
    private val reads = mutableListOf<Pair<String, String>>()
    private val shown = mutableListOf<DiffRequest>()
    private val logged = mutableListOf<String>()
    private var retried = 0
    /** Refs at which reading fails, as `git show <ref>:<path>` does for a file added or deleted after it. */
    private val missingAt = mutableSetOf<String>()

    private fun handlers() = IdeHandlers(
        project = project,
        readAtRef = { ref, path ->
            reads += ref to path
            if (ref in missingAt) throw IllegalStateException("git show $ref:$path failed (exit 128)")
            "content of $path at $ref\n"
        },
        retryCore = {
            retried++
            true
        },
        showDiff = { _, request -> shown += request },
        log = { logged += it },
    )

    private fun params(vararg pairs: Pair<String, String>) = JsonObject(pairs.associate { it.first to JsonPrimitive(it.second) })

    fun `test openDiff reads both refs and logs the opened diff line`() {
        val result = runBlocking {
            handlers().handle(
                "ide.openDiff",
                params("path" to "src/app.ts", "leftRef" to "base123", "rightRef" to "head456", "title" to "app.ts (S1)"),
            )
        }
        PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()

        assertEquals(JsonNull, result)
        assertEquals(listOf("base123" to "src/app.ts", "head456" to "src/app.ts"), reads)
        val request = shown.single() as SimpleDiffRequest
        assertEquals("app.ts (S1)", request.title)
        val texts = request.contents.map { (it as DocumentContent).document.text }
        assertEquals(listOf("content of src/app.ts at base123\n", "content of src/app.ts at head456\n"), texts)
        assertEquals(listOf("base123", "head456"), request.contentTitles)
        assertEquals(listOf("Orchestra: opened diff src/app.ts base123..head456"), logged)
    }

    fun `test openDiff of a file added after the left ref compares it with an empty left side`() {
        missingAt += "base123"
        runBlocking {
            handlers().handle("ide.openDiff", params("path" to "src/new.ts", "leftRef" to "base123", "rightRef" to "head456"))
        }
        PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()

        val request = shown.single() as SimpleDiffRequest
        val texts = request.contents.map { (it as DocumentContent).document.text }
        assertEquals(listOf("", "content of src/new.ts at head456\n"), texts)
        assertEquals(listOf("Orchestra: opened diff src/new.ts base123..head456"), logged)
    }

    fun `test openDiff of a file deleted by the right ref compares it with an empty right side`() {
        missingAt += "head456"
        runBlocking {
            handlers().handle("ide.openDiff", params("path" to "src/old.ts", "leftRef" to "base123", "rightRef" to "head456"))
        }
        PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()

        val texts = (shown.single() as SimpleDiffRequest).contents.map { (it as DocumentContent).document.text }
        assertEquals(listOf("content of src/old.ts at base123\n", ""), texts)
    }

    fun `test openDiff fails without logging when neither side can be read`() {
        missingAt += setOf("base123", "head456")
        val error = runCatching {
            runBlocking {
                handlers().handle("ide.openDiff", params("path" to "src/x.ts", "leftRef" to "base123", "rightRef" to "head456"))
            }
        }.exceptionOrNull()
        PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()

        assertTrue(error?.message.orEmpty().contains("git show base123:src/x.ts"))
        assertEquals(emptyList<DiffRequest>(), shown)
        assertEquals(emptyList<String>(), logged)
    }

    fun `test getContext returns base path and theme`() {
        val result = runBlocking { handlers().handle("ide.getContext", JsonObject(emptyMap())) }.jsonObject
        assertEquals(JsonPrimitive(project.basePath), result["workspaceRoot"])
        assertTrue((result["theme"] as JsonPrimitive).content in setOf("dark", "light"))
        assertEquals(JsonPrimitive("en"), result["language"])
    }

    fun `test retryCore asks the core service to retry`() {
        val result = runBlocking { handlers().handle("ide.retryCore", JsonObject(emptyMap())) }.jsonObject
        assertEquals(1, retried)
        assertEquals(JsonPrimitive(true), result["retried"])
    }

    fun `test unknown methods fail`() {
        val error = runCatching { runBlocking { handlers().handle("ide.nope", JsonObject(emptyMap())) } }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("ide.nope"))
    }
}
