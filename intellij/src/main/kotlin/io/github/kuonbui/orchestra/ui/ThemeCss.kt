package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.ui.JBColor
import com.intellij.util.ui.UIUtil
import kotlinx.serialization.json.JsonPrimitive
import java.awt.Color

/**
 * The `--vscode-*` CSS variables the web-ui reads (packages/web-ui/src/index.css), from IDE colors and font. A test
 * checks that every variable the web-ui sources use is here.
 */
fun themeCssVariables(background: Color, foreground: Color, fontFamily: String, fontSize: Int): Map<String, String> =
    mapOf(
        "--vscode-editor-background" to css(background),
        "--vscode-editor-foreground" to css(foreground),
        "--vscode-font-family" to "${JsonPrimitive(fontFamily)}, system-ui, sans-serif",
        "--vscode-font-size" to "${fontSize}px",
    )

/** The variables for the current IDE theme: the editor scheme's colors and the UI font. */
fun currentThemeCssVariables(): Map<String, String> {
    val scheme = EditorColorsManager.getInstance().globalScheme
    val font = UIUtil.getLabelFont()
    return themeCssVariables(
        background = scheme.defaultBackground,
        foreground = scheme.defaultForeground,
        fontFamily = font.family,
        fontSize = font.size,
    )
}

fun isDarkTheme(): Boolean = !JBColor.isBright()

/** JavaScript that sets [vars] on the document root and its color scheme. Values are JSON-quoted. */
fun themeScript(vars: Map<String, String>, dark: Boolean): String = buildString {
    append("(function(){var s=document.documentElement.style;")
    for ((name, value) in vars) {
        append("s.setProperty(").append(JsonPrimitive(name)).append(',').append(JsonPrimitive(value)).append(");")
    }
    append("s.colorScheme=").append(JsonPrimitive(if (dark) "dark" else "light")).append(";})();")
}

private fun css(c: Color) = "#%02x%02x%02x".format(c.red, c.green, c.blue)
