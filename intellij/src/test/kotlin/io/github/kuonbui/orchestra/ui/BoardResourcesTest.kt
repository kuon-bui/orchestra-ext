package io.github.kuonbui.orchestra.ui

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class BoardResourcesTest {
    private val files = mapOf(
        "/web-ui/index.html" to "<html></html>".toByteArray(),
        "/web-ui/assets/index.js" to "console.log(1)".toByteArray(),
        "/web-ui/assets/index.css" to "body{}".toByteArray(),
    )
    private val load: (String) -> ByteArray? = { files[it] }

    @Test
    fun `only the board host counts as the board page`() {
        assertTrue(isBoardUrl("http://orchestra.localhost/index.html?host=intellij"))
        assertTrue(isBoardUrl("http://orchestra.localhost/"))
        assertTrue(!isBoardUrl("https://orchestra.localhost/"))
        assertTrue(!isBoardUrl("http://orchestra.localhost.evil.example/"))
        assertTrue(!isBoardUrl("https://example.com/?u=http://orchestra.localhost/"))
        assertTrue(!isBoardUrl("devtools://devtools/bundled/inspector.html"))
        assertTrue(!isBoardUrl("not a url"))
        assertTrue(!isBoardUrl(null))
    }

    @Test
    fun `serves the board page with the CSP header`() {
        val r = boardResource("http://orchestra.localhost/index.html?host=intellij", load)!!
        assertEquals("text/html", r.mimeType)
        val csp = r.headers.getValue("Content-Security-Policy")
        assertTrue(csp.contains("script-src 'self'") && !csp.contains("unsafe-eval"), csp)
        assertTrue(csp.contains("default-src 'none'"), csp)
    }

    @Test
    fun `serves assets by path with their mime type`() {
        assertEquals("text/javascript", boardResource("http://orchestra.localhost/assets/index.js", load)!!.mimeType)
        assertEquals("text/css", boardResource("http://orchestra.localhost/assets/index.css", load)!!.mimeType)
    }

    @Test
    fun `other hosts, missing files and path traversal are not served`() {
        assertNull(boardResource("http://example.com/index.html", load))
        assertNull(boardResource("http://orchestra.localhost/missing.js", load))
        assertNull(boardResource("http://orchestra.localhost/../META-INF/plugin.xml", load))
        assertNull(boardResource("http://orchestra.localhost/assets/%2e%2e/%2e%2e/x", load))
    }

    @Test
    fun `the board url asks the web-ui for the IntelliJ bridge`() {
        assertEquals("http://orchestra.localhost/index.html?host=intellij", BOARD_URL)
    }
}
