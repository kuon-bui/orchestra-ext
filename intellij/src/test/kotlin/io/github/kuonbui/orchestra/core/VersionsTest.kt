package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class VersionsTest {
    @Test
    fun `plugin version comes from the build, not from the platform's plugin manager`() {
        val gradleVersion = java.util.Properties().apply {
            java.nio.file.Files.newBufferedReader(java.nio.file.Path.of("gradle.properties")).use { load(it) }
        }.getProperty("pluginVersion")
        assertEquals(gradleVersion, pluginVersion())
    }

    @Test
    fun `0_2_0 is older than 0_10_0`() {
        assertTrue(compareVersions("0.2.0", "0.10.0") < 0)
        assertTrue(compareVersions("1.0.0", "0.9.9") > 0)
        assertEquals(0, compareVersions("0.3.0-beta.1", "0.3.0"))
        assertEquals(0, compareVersions("0.3", "0.3.0"))
    }

    @Test
    fun `notice text exact`() {
        assertEquals(
            "Orchestra core v0.2.0 is older than this plugin, some features are unavailable. Close the other IDE " +
                "windows on this repo (or let the core go idle) and reopen the board to start the newer core.",
            olderCoreNotice("0.2.0", "0.3.0"),
        )
    }

    @Test
    fun `no notice for an equal or newer core`() {
        assertNull(olderCoreNotice("0.3.0", "0.3.0"))
        assertNull(olderCoreNotice("0.4.0", "0.3.0"))
    }
}
