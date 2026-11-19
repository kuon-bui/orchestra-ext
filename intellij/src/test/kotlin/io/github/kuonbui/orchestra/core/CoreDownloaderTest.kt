package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest

class CoreDownloaderTest {
    @TempDir
    lateinit var tmp: Path

    private val body = "the core binary".toByteArray()
    private val sha = MessageDigest.getInstance("SHA-256").digest(body).joinToString("") { "%02x".format(it) }
    private val dest get() = tmp.resolve("core").resolve("0.3.0").resolve("orchestra-core-linux-x64")

    private fun serving(bytes: ByteArray) = CoreDownloader { _, out, progress, cancelled ->
        for (chunk in bytes.toList().chunked(4)) {
            if (cancelled()) throw DownloadCancelledException()
            out.write(chunk.toByteArray())
            progress(chunk.size.toLong())
        }
    }

    private fun leftovers(): List<Path> =
        if (Files.isDirectory(dest.parent)) Files.list(dest.parent).use { it.toList() } else emptyList()

    @Test
    fun `success moves the file into place`() {
        var seen = 0L
        val path = serving(body).download(CoreAsset("https://x/core", sha, body.size.toLong()), dest, progress = { seen += it })
        assertEquals(dest, path)
        assertArrayEquals(body, Files.readAllBytes(dest))
        assertEquals(body.size.toLong(), seen)
        assertEquals(listOf(dest), leftovers())
        if (dest.fileSystem.supportedFileAttributeViews().contains("posix")) assertTrue(Files.isExecutable(dest))
    }

    @Test
    fun `hash mismatch removes the temp file and leaves no core`() {
        val wrong = "0".repeat(64)
        val error = assertThrows(CoreDownloadException::class.java) {
            serving(body).download(CoreAsset("https://x/core", wrong, body.size.toLong()), dest)
        }
        assertTrue(error.message!!.contains("SHA-256"), error.message)
        assertFalse(Files.exists(dest))
        assertEquals(emptyList<Path>(), leftovers())
    }

    @Test
    fun `size mismatch removes the temp file`() {
        assertThrows(CoreDownloadException::class.java) {
            serving(body).download(CoreAsset("https://x/core", sha, body.size + 1L), dest)
        }
        assertEquals(emptyList<Path>(), leftovers())
    }

    @Test
    fun `cancel removes the temp file`() {
        var calls = 0
        assertThrows(DownloadCancelledException::class.java) {
            serving(body).download(CoreAsset("https://x/core", sha, body.size.toLong()), dest, cancelled = { ++calls > 2 })
        }
        assertFalse(Files.exists(dest))
        assertEquals(emptyList<Path>(), leftovers())
    }

    @Test
    fun `a failed fetch removes the temp file and keeps an existing core`() {
        Files.createDirectories(dest.parent)
        Files.writeString(dest, "old core")
        val failing = CoreDownloader { _, out, _, _ ->
            out.write(1)
            throw java.io.IOException("connection reset")
        }
        assertThrows(CoreDownloadException::class.java) { failing.download(CoreAsset("https://x/core", sha, 15), dest) }
        assertEquals("old core", Files.readString(dest))
        assertEquals(listOf(dest), leftovers())
    }
}
