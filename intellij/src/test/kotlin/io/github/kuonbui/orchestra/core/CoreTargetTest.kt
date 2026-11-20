package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class CoreTargetTest {
    @Test
    fun `Windows 11 amd64 is win32-x64`() = assertEquals("win32-x64", coreTarget("Windows 11", "amd64"))

    @Test
    fun `Mac OS X aarch64 is darwin-arm64`() = assertEquals("darwin-arm64", coreTarget("Mac OS X", "aarch64"))

    @Test
    fun `Mac OS X x86_64 is darwin-x64`() = assertEquals("darwin-x64", coreTarget("Mac OS X", "x86_64"))

    @Test
    fun `Linux aarch64 is linux-arm64`() = assertEquals("linux-arm64", coreTarget("Linux", "aarch64"))

    @Test
    fun `Linux amd64 is linux-x64`() = assertEquals("linux-x64", coreTarget("Linux", "amd64"))

    @Test
    fun `unsupported targets are null`() {
        assertNull(coreTarget("Windows 11", "aarch64"))
        assertNull(coreTarget("FreeBSD", "amd64"))
        assertNull(coreTarget("Linux", "riscv64"))
    }

    @Test
    fun `exe suffix only on win32`() {
        assertEquals("orchestra-core-win32-x64.exe", coreFileName("win32-x64"))
        assertEquals("orchestra-core-linux-x64", coreFileName("linux-x64"))
        assertEquals("orchestra-core-darwin-arm64", coreFileName("darwin-arm64"))
    }
}
