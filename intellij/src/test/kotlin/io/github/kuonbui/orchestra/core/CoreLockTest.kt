package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path

class CoreLockTest {
    @TempDir
    lateinit var repo: Path

    private fun writeLock(text: String) {
        Files.createDirectories(repo.resolve(".orchestra"))
        Files.writeString(repo.resolve(".orchestra").resolve("core.lock"), text)
    }

    @Test
    fun `reads a valid lock`() {
        writeLock(
            """{"port":51234,"token":"abc","pid":4321,"coreVersion":"0.3.0","protocolVersion":1,"startedAt":1700000000000}""",
        )
        assertEquals(CoreLock(51234, "abc", 4321, "0.3.0", 1, 1700000000000), readCoreLock(repo))
    }

    @Test
    fun `null for port 0`() {
        writeLock("""{"port":0,"token":"abc","pid":4321,"coreVersion":"0.3.0","protocolVersion":1,"startedAt":1}""")
        assertNull(readCoreLock(repo))
    }

    @Test
    fun `null for malformed json`() {
        writeLock("""{"port":51234,"token":""")
        assertNull(readCoreLock(repo))
    }

    @Test
    fun `null when a required field is missing or the file is absent`() {
        assertNull(readCoreLock(repo))
        writeLock("""{"port":51234,"pid":4321,"protocolVersion":1}""")
        assertNull(readCoreLock(repo))
    }
}
