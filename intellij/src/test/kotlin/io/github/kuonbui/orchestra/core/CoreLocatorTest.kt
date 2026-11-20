package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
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

    private val asset = CoreAsset("https://example.invalid/orchestra-core-linux-x64", "ab", 1)
    private val table = CoreChecksums("0.3.0", mapOf("linux-x64" to asset))

    @Test
    fun `resolve finds the configured or downloaded core first`() {
        assertEquals(
            CoreLocator.Resolution.Found(downloaded),
            CoreLocator.resolve("", home, "0.3.0", "linux-x64", table) { it == downloaded },
        )
    }

    @Test
    fun `dev build without a core asks for the setting`() {
        val r = CoreLocator.resolve("", home, "0.3.0", "linux-x64", null) { false }
        assertEquals(CoreLocator.Resolution.Unavailable("Set the Orchestra core path in Settings | Tools | Orchestra"), r)
    }

    @Test
    fun `release build without the core downloads it for this target`() {
        assertEquals(
            CoreLocator.Resolution.Download(asset, downloaded),
            CoreLocator.resolve("", home, "0.3.0", "linux-x64", table) { false },
        )
    }

    @Test
    fun `unsupported target or a table without it cannot download`() {
        val r = CoreLocator.resolve("", home, "0.3.0", "linux-arm64", table) { false }
        assertTrue(r is CoreLocator.Resolution.Unavailable)
        assertTrue(CoreLocator.resolve("", home, "0.3.0", null, table) { false } is CoreLocator.Resolution.Unavailable)
    }
}
