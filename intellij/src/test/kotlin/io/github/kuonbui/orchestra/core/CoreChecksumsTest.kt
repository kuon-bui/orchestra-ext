package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class CoreChecksumsTest {
    @Test
    fun `dev build has no table`() {
        assertNull(CoreChecksums.load { null })
        assertNull(CoreChecksums.parse("""{"version":"0.3.0","targets":{}}"""))
        assertNull(CoreChecksums.parse("not json"))
    }

    @Test
    fun `parses the table`() {
        val table = CoreChecksums.parse(
            """{"version":"0.3.0","targets":{"linux-x64":{"url":"https://example.invalid/orchestra-core-linux-x64","sha256":"AB12","size":42}}}""",
        )!!
        assertEquals("0.3.0", table.version)
        assertEquals(CoreAsset("https://example.invalid/orchestra-core-linux-x64", "ab12", 42), table.targets["linux-x64"])
    }

    @Test
    fun `entries with a missing field are dropped`() {
        val table = CoreChecksums.parse(
            """{"version":"0.3.0","targets":{"linux-x64":{"url":"u","sha256":"aa"},"darwin-arm64":{"url":"u","sha256":"bb","size":1}}}""",
        )!!
        assertEquals(setOf("darwin-arm64"), table.targets.keys)
    }
}
