package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.nio.file.Path

class CoreLocatorTest {
    private val home = Path.of("/home/u/.orchestra")
    private val downloaded = home.resolve("core").resolve("0.3.0").resolve("orchestra-core-linux-x64")

    @Test
    fun `the setting wins when the file exists`() {
        val custom = Path.of("/opt/orchestra-core")
        assertEquals(custom, CoreLocator.locate("/opt/orchestra-core", home, "0.3.0", "linux-x64") { it == custom })
    }

    @Test
    fun `a missing setting falls back to the downloaded core of this version`() {
        assertEquals(downloaded, CoreLocator.locate("/missing", home, "0.3.0", "linux-x64") { it == downloaded })
        assertEquals(downloaded, CoreLocator.locate("", home, "0.3.0", "linux-x64") { it == downloaded })
    }

    @Test
    fun `null when nothing is there or the target is unsupported`() {
        assertNull(CoreLocator.locate("", home, "0.3.0", "linux-x64") { false })
        assertNull(CoreLocator.locate("", home, "0.3.0", null) { true })
    }
}
