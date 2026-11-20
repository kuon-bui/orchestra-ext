package io.github.kuonbui.orchestra.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIf
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit

/**
 * Starts the real core from source (`node packages/core/src/cli/main.ts serve`) through [CoreSupervisor]. Skipped
 * without `node` on PATH. The core gets a temp ORCHESTRA_HOME whose config points the built-in `agy` at a missing
 * file, so its health probe never launches the user's real Antigravity CLI.
 */
@EnabledIf("canRun")
class CoreServiceIntegrationTest {
    companion object {
        private val repoRoot: Path? = System.getProperty("orchestra.repoRoot")?.let { Path.of(it) }
        private val node: String? = findOnPath(if (isWindows()) "node.exe" else "node")
        private val mainTs: Path? = repoRoot?.resolve("packages/core/src/cli/main.ts")

        @JvmStatic
        fun canRun(): Boolean = node != null && mainTs != null && Files.isRegularFile(mainTs)

        private fun isWindows() = System.getProperty("os.name").startsWith("Windows")

        private fun findOnPath(name: String): String? =
            System.getenv("PATH").orEmpty().split(File.pathSeparatorChar)
                .map { Path.of(it.trim('"')).resolve(name) }
                .firstOrNull { Files.isRegularFile(it) }
                ?.toString()
    }

    // Not @TempDir: on Windows the stopped core's SQLite files stay locked for a moment, so deletion is retried.
    private val tmp: Path = Files.createTempDirectory("orchestra-core-it-")

    @AfterEach
    fun cleanup() {
        repeat(40) {
            try {
                tmp.toFile().walkBottomUp().forEach { f -> if (f.exists() && !f.delete()) throw java.io.IOException("$f") }
                return
            } catch (_: java.io.IOException) {
                Thread.sleep(250)
            }
        }
    }

    private fun run(dir: Path, vararg cmd: String) {
        val p = ProcessBuilder(*cmd).directory(dir.toFile()).redirectErrorStream(true).start()
        p.inputStream.readAllBytes()
        check(p.waitFor(60, TimeUnit.SECONDS) && p.exitValue() == 0) { "${cmd.joinToString(" ")} failed" }
    }

    private fun gitRepo(): Path {
        val repo = Files.createDirectories(tmp.resolve("repo"))
        run(repo, "git", "init", "-q", "-b", "main")
        run(repo, "git", "config", "user.email", "test@example.invalid")
        run(repo, "git", "config", "user.name", "Test")
        Files.writeString(repo.resolve("README.md"), "# sample\n")
        run(repo, "git", "add", ".")
        run(repo, "git", "commit", "-q", "-m", "init")
        return repo
    }

    private fun home(): Path {
        val home = Files.createDirectories(tmp.resolve("home"))
        val agy = home.resolve("agy-not-installed").toString().replace("\\", "\\\\")
        Files.writeString(
            home.resolve("config.json"),
            """{"version":1,"agents":{"agy":{"transport":"acp","command":"$agy","roles":["implementer","reviewer"],"maxConcurrent":1}}}""",
        )
        return home
    }

    @Test
    fun `connects through a spawned core and a second supervisor joins the same core`() = runBlocking {
        val repo = gitRepo()
        val home = home()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        fun supervisor() = CoreSupervisor(
            repo = repo,
            clientName = "IntelliJ IDEA (test)",
            clientVersion = "0.0.1",
            locateCore = { listOf(node!!, mainTs.toString()) },
            coreEnv = { mapOf("ORCHESTRA_HOME" to home.toString()) },
            scope = scope,
        )
        val first = supervisor()
        val second = supervisor()
        var pid: Long? = null
        try {
            val connection = withTimeout(90_000) { first.connection() }
            val state = first.state.value
            assertTrue(state is CoreState.Connected, "state is $state")
            assertEquals(0, connection.call("task.list", JsonObject(emptyMap())).jsonObject["items"]!!.jsonArray.size)

            val lock = readCoreLock(repo)
            assertNotNull(lock)
            pid = lock!!.pid
            // The client (0.0.1) is older than any real core, so there is no older-core notice.
            assertEquals(null, first.olderCoreNotice)

            withTimeout(30_000) { second.connection() }
            assertTrue(second.state.value is CoreState.Connected)
            assertEquals(pid, readCoreLock(repo)!!.pid, "the second supervisor must join the running core")
        } finally {
            first.dispose()
            second.dispose()
            scope.cancel()
            pid?.let { p ->
                ProcessHandle.of(p).ifPresent { h ->
                    h.descendants().forEach { it.destroyForcibly() }
                    h.destroyForcibly()
                    h.onExit().get(10, TimeUnit.SECONDS)
                }
            }
        }
    }
}
