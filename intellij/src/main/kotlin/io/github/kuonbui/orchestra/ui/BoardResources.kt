package io.github.kuonbui.orchestra.ui

import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.callback.CefCallback
import org.cef.handler.CefRequestHandlerAdapter
import org.cef.handler.CefResourceHandler
import org.cef.handler.CefResourceHandlerAdapter
import org.cef.handler.CefResourceRequestHandler
import org.cef.handler.CefResourceRequestHandlerAdapter
import org.cef.misc.BoolRef
import org.cef.misc.IntRef
import org.cef.misc.StringRef
import org.cef.network.CefRequest
import org.cef.network.CefResponse
import java.net.URI

/** Host the board is served from. Requests to it never reach the network: [BoardRequestHandler] answers them. */
const val BOARD_HOST = "orchestra.localhost"

/** `?host=intellij` makes the web-ui pick the IntelliJ bridge before `cefQuery` exists (decisions P3.5). */
const val BOARD_URL = "http://$BOARD_HOST/index.html?host=intellij"

/** Whether [url] is a page of the bundled board: only those get `cefQuery` and core frames. */
fun isBoardUrl(url: String?): Boolean = try {
    val uri = URI(url ?: return false)
    uri.scheme == "http" && uri.host == BOARD_HOST
} catch (_: Exception) {
    false
}

/** Same rules as the VS Code webview: no eval, only the bundle's own scripts and styles, no network. */
const val BOARD_CSP =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "font-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

class BoardResource(val bytes: ByteArray, val mimeType: String, val headers: Map<String, String>)

private val MIME = mapOf(
    "html" to "text/html",
    "js" to "text/javascript",
    "css" to "text/css",
    "svg" to "image/svg+xml",
    "png" to "image/png",
    "woff2" to "font/woff2",
    "json" to "application/json",
)

/**
 * The plugin resource behind a board URL: `http://orchestra.localhost/<path>` is `/web-ui/<path>` (copied from
 * packages/web-ui/dist at build time). Null for other hosts, missing files and paths that leave `/web-ui`.
 */
fun boardResource(url: String, load: (String) -> ByteArray? = ::classpathResource): BoardResource? {
    val uri = try {
        URI(url)
    } catch (_: Exception) {
        return null
    }
    if (uri.host != BOARD_HOST) return null
    val path = uri.path.orEmpty().ifEmpty { "/" }.let { if (it == "/") "/index.html" else it }
    val segments = path.split('/').filter { it.isNotEmpty() }
    if (segments.isEmpty() || segments.any { it == ".." || it == "." || it.contains('\\') }) return null
    val bytes = load("/web-ui/" + segments.joinToString("/")) ?: return null
    val ext = segments.last().substringAfterLast('.', "")
    val headers = buildMap {
        put("Cache-Control", "no-store")
        put("X-Content-Type-Options", "nosniff")
        if (ext == "html") put("Content-Security-Policy", BOARD_CSP)
    }
    return BoardResource(bytes, MIME[ext] ?: "application/octet-stream", headers)
}

private fun classpathResource(path: String): ByteArray? =
    BoardResource::class.java.getResourceAsStream(path)?.use { it.readAllBytes() }

/** Answers every request of the board browser to [BOARD_HOST] from the plugin's resources (404 otherwise). */
class BoardRequestHandler : CefRequestHandlerAdapter() {
    /** The board browser stays on the board: any navigation elsewhere is cancelled. */
    override fun onBeforeBrowse(
        browser: CefBrowser?,
        frame: CefFrame?,
        request: CefRequest?,
        userGesture: Boolean,
        isRedirect: Boolean,
    ): Boolean = request?.url.let { it != "about:blank" && !isBoardUrl(it) }

    override fun getResourceRequestHandler(
        browser: CefBrowser?,
        frame: CefFrame?,
        request: CefRequest,
        isNavigation: Boolean,
        isDownload: Boolean,
        requestInitiator: String?,
        disableDefaultHandling: BoolRef?,
    ): CefResourceRequestHandler? {
        val host = try {
            URI(request.url).host
        } catch (_: Exception) {
            null
        }
        if (host != BOARD_HOST) return null
        return object : CefResourceRequestHandlerAdapter() {
            override fun getResourceHandler(browser: CefBrowser?, frame: CefFrame?, request: CefRequest): CefResourceHandler =
                StaticResourceHandler(boardResource(request.url))
        }
    }
}

/**
 * Extends the adapter rather than implementing [CefResourceHandler]: JCEF in IntelliJ 2026.2 added abstract `open`,
 * `read` and `skip`, which the adapter implements in their backwards-compatible form (CEF then calls
 * `processRequest`/`readResponse` below). Implementing the interface directly fails there with AbstractMethodError.
 */
private class StaticResourceHandler(private val resource: BoardResource?) : CefResourceHandlerAdapter() {
    private var offset = 0

    override fun processRequest(request: CefRequest, callback: CefCallback): Boolean {
        callback.Continue()
        return true
    }

    override fun getResponseHeaders(response: CefResponse, responseLength: IntRef, redirectUrl: StringRef) {
        if (resource == null) {
            response.status = 404
            response.statusText = "Not Found"
            response.mimeType = "text/plain"
            responseLength.set(0)
            return
        }
        response.status = 200
        response.mimeType = resource.mimeType
        for ((name, value) in resource.headers) response.setHeaderByName(name, value, true)
        responseLength.set(resource.bytes.size)
    }

    override fun readResponse(dataOut: ByteArray, bytesToRead: Int, bytesRead: IntRef, callback: CefCallback): Boolean {
        val bytes = resource?.bytes ?: return false
        if (offset >= bytes.size) {
            bytesRead.set(0)
            return false
        }
        val n = minOf(bytesToRead, bytes.size - offset)
        System.arraycopy(bytes, offset, dataOut, 0, n)
        offset += n
        bytesRead.set(n)
        return true
    }

    override fun cancel() {}
}
