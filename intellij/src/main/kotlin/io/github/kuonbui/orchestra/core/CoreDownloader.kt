package io.github.kuonbui.orchestra.core

import java.io.IOException
import java.io.OutputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.DigestOutputStream
import java.security.MessageDigest
import java.time.Duration

class CoreDownloadException(message: String, cause: Throwable? = null) : Exception(message, cause)

class DownloadCancelledException : Exception("Download cancelled")

/**
 * Downloads one core binary and only puts it in place when it matches the embedded table: written to a temp file next
 * to `dest`, checked for size and SHA-256, made executable on POSIX, then moved into place atomically. The temp file
 * is removed on any failure or cancel, and an existing core at `dest` is untouched until the new one is complete.
 * [fetch] writes the body of `url` to `out`, reports bytes through `progress` and stops when `cancelled` says so.
 */
class CoreDownloader(
    private val fetch: (url: String, out: OutputStream, progress: (Long) -> Unit, cancelled: () -> Boolean) -> Unit = ::httpFetch,
) {
    fun download(entry: CoreAsset, dest: Path, cancelled: () -> Boolean = { false }, progress: (Long) -> Unit = {}): Path {
        Files.createDirectories(dest.parent)
        val temp = Files.createTempFile(dest.parent, dest.fileName.toString() + ".", ".part")
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            try {
                DigestOutputStream(Files.newOutputStream(temp), digest).use { out -> fetch(entry.url, out, progress, cancelled) }
            } catch (e: DownloadCancelledException) {
                throw e
            } catch (e: Exception) {
                throw CoreDownloadException("Could not download the Orchestra core from ${entry.url}: ${e.message ?: e}", e)
            }
            if (cancelled()) throw DownloadCancelledException()
            val actualSize = Files.size(temp)
            if (actualSize != entry.size) {
                throw CoreDownloadException("Downloaded core is $actualSize bytes, expected ${entry.size} (${entry.url})")
            }
            val sha = digest.digest().joinToString("") { "%02x".format(it) }
            if (!sha.equals(entry.sha256, ignoreCase = true)) {
                throw CoreDownloadException("Downloaded core has SHA-256 $sha, expected ${entry.sha256} (${entry.url})")
            }
            if (temp.fileSystem.supportedFileAttributeViews().contains("posix")) {
                Files.setPosixFilePermissions(temp, PosixFilePermissions.fromString("rwxr-xr-x"))
            }
            try {
                Files.move(temp, dest, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(temp, dest, StandardCopyOption.REPLACE_EXISTING)
            }
            return dest
        } finally {
            Files.deleteIfExists(temp)
        }
    }
}

/** GET [url] (following GitHub's redirect to its storage) in 64 KiB chunks, checking [cancelled] between them. */
fun httpFetch(url: String, out: OutputStream, progress: (Long) -> Unit, cancelled: () -> Boolean) {
    val client = HttpClient.newBuilder()
        .followRedirects(HttpClient.Redirect.NORMAL)
        .connectTimeout(Duration.ofSeconds(30))
        .build()
    val request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMinutes(10)).GET().build()
    val response = client.send(request, HttpResponse.BodyHandlers.ofInputStream())
    response.body().use { body ->
        if (response.statusCode() != 200) throw IOException("HTTP ${response.statusCode()}")
        val buffer = ByteArray(64 * 1024)
        while (true) {
            if (cancelled()) throw DownloadCancelledException()
            val n = body.read(buffer)
            if (n < 0) break
            out.write(buffer, 0, n)
            progress(n.toLong())
        }
    }
}
