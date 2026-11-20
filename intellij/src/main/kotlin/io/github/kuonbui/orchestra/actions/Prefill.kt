package io.github.kuonbui.orchestra.actions

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The create-form description for "New Task from Selection", the same as VS Code's: `<path>:<line>[-<line>]`, a blank
 * line, then the selection in a fenced block. Without a selection only the file and the cursor line. Lines are
 * 0-based in, 1-based out.
 */
fun selectionDescription(relPath: String, startLine: Int, endLine: Int, languageId: String?, text: String?): String {
    val lines = if (endLine > startLine) "${startLine + 1}-${endLine + 1}" else "${startLine + 1}"
    val where = "$relPath:$lines"
    if (text.isNullOrEmpty()) return where
    return listOf(where, "", "```${languageId.orEmpty()}", text, "```").joinToString("\n")
}

/** The host notification that opens the board's create form with [description] (web-ui, P3.5). */
fun prefillFrame(description: String): JsonObject = buildJsonObject {
    put("jsonrpc", "2.0")
    put("method", "host.prefillTask")
    put("params", buildJsonObject { put("description", description) })
}
