package io.github.kuonbui.orchestra.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicInteger

/** No core is ever started here: the repo has no lock, and `locateCore` fails or `spawn` is a no-op. */
class CoreSupervisorTest {
    @TempDir
    lateinit var repo: Path

    private val scope = CoroutineScope(SupervisorJob())

    @AfterEach
    fun tearDown() = scope.cancel()

    private fun supervisor(locateCore: suspend () -> List<String>?, spawns: AtomicInteger = AtomicInteger()) =
        CoreSupervisor(
            repo = repo,
            clientName = "test",
            clientVersion = "0.0.0",
            locateCore = locateCore,
            scope = scope,
            lockTimeoutMs = 300,
            pollMs = 20,
            spawn = { _, _, _ -> spawns.incrementAndGet() },
        )

    @Test
    fun `concurrent callers share one failing attempt`() = runBlocking {
        val locates = AtomicInteger()
        val sup = supervisor({
            locates.incrementAndGet()
            delay(200)
            null
        })
        val results = (1..5).map { async { runCatching { sup.connection() } } }.awaitAll()
        assertEquals(1, locates.get())
        assertTrue(results.all { it.exceptionOrNull() is CoreUnavailableException })
        assertTrue(sup.state.value is CoreState.Failed)
    }

    @Test
    fun `concurrent callers share one spawn that never writes a lock`() = runBlocking {
        val spawns = AtomicInteger()
        val sup = supervisor({ listOf("core") }, spawns)
        val results = (1..4).map { async { runCatching { sup.connection() } } }.awaitAll()
        assertEquals(1, spawns.get())
        assertTrue(results.all { it.isFailure })
    }

    @Test
    fun `idle until something asks for the core, then starting`() = runBlocking {
        val sup = supervisor({
            delay(200)
            null
        })
        assertEquals(CoreState.Idle, sup.state.value)
        val attempt = async { runCatching { sup.connection() } }
        delay(50)
        assertEquals(CoreState.Starting, sup.state.value)
        attempt.await()
        assertTrue(sup.state.value is CoreState.Failed)
    }

    @Test
    fun `currentOrPending never connects`() = runBlocking {
        val locates = AtomicInteger()
        val sup = supervisor({
            locates.incrementAndGet()
            null
        })
        assertNull(sup.currentOrPending())
        runCatching { sup.connection() }
        assertNull(sup.currentOrPending())
        assertEquals(1, locates.get())
    }

    @Test
    fun `currentOrPending joins an attempt in flight`() = runBlocking {
        val locates = AtomicInteger()
        val sup = supervisor({
            locates.incrementAndGet()
            delay(200)
            null
        })
        val first = async { runCatching { sup.connection() } }
        delay(50)
        assertNull(sup.currentOrPending())
        // It waited for the attempt in flight instead of answering at once.
        assertTrue(first.isCompleted)
        assertEquals(1, locates.get())
    }
}
