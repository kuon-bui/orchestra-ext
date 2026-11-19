package io.github.kuonbui.orchestra.ui

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.awt.Color
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.extension
import kotlin.io.path.readText

class ThemeCssTest {
    private val vars = themeCssVariables(
        background = Color(0x1e, 0x1f, 0x22),
        foreground = Color(0xdf, 0xe1, 0xe5),
        fontFamily = "Inter",
        fontSize = 13,
    )

    @Test
    fun `theme variables cover every --vscode var the web-ui reads`() {
        val webUi = Path.of(System.getProperty("orchestra.repoRoot"), "packages", "web-ui")
        val skipped = setOf("node_modules", "dist", "test")
        val sources = Files.walk(webUi).use { paths ->
            paths.filter { p ->
                Files.isRegularFile(p) &&
                    p.extension in setOf("ts", "tsx", "css", "js", "html") &&
                    webUi.relativize(p).none { it.toString() in skipped }
            }.toList()
        }
        val pattern = Regex("--vscode-[a-zA-Z0-9-]+")
        val used = sources.flatMap { file -> pattern.findAll(file.readText()).map { it.value }.toList() }.toSet()
        assertTrue(used.isNotEmpty(), "found no --vscode vars under $webUi")
        assertEquals(emptySet<String>(), used - vars.keys, "variables the web-ui reads but the plugin does not set")
    }

    @Test
    fun `values are css colors and sizes`() {
        assertEquals("#1e1f22", vars["--vscode-editor-background"])
        assertEquals("#dfe1e5", vars["--vscode-editor-foreground"])
        assertEquals("13px", vars["--vscode-font-size"])
        assertEquals("\"Inter\", system-ui, sans-serif", vars["--vscode-font-family"])
    }

    @Test
    fun `the script sets each variable and the color scheme`() {
        val js = themeScript(mapOf("--vscode-font-size" to "13px", "--vscode-font-family" to "\"A\""), dark = true)
        assertTrue(js.contains("s.setProperty(\"--vscode-font-size\",\"13px\")"), js)
        assertTrue(js.contains("s.setProperty(\"--vscode-font-family\",\"\\\"A\\\"\")"), js)
        assertTrue(js.contains("s.colorScheme=\"dark\""), js)
    }
}
