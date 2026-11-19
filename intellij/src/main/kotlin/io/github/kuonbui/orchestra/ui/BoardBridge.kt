package io.github.kuonbui.orchestra.ui

import io.github.kuonbui.orchestra.core.FrameSink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/**
 * Routes the board's frames (web-ui `createIntelliJBridge`, contract in docs/decisions.md P3.5): `ide.*` requests are
 * answered here by [ide]; every other frame goes verbatim to the core. Everything for the page goes through [push]
 * (the panel calls `window.orchestraReceive`). [core] gives the connection, or null when there is none; a request
 * sent then is answered with `core not connected`.
 */
class BoardBridge(
    private val scope: CoroutineScope,
    private val core: suspend () -> FrameSink?,
    private val ide: suspend (method: String, params: JsonObject) -> JsonElement,
    private val push: (String) -> Unit,
) {
    fun onPageFrame(raw: String) {
        val frame = try {
            Json.parseToJsonElement(raw).jsonObject
        } catch (_: Exception) {
            return
        }
        val id = frame["id"]?.takeUnless { it is JsonNull }
        val method = (frame["method"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (method != null && method.startsWith("ide.")) {
            if (id == null) return
            val params = frame["params"] as? JsonObject ?: JsonObject(emptyMap())
            scope.launch {
                val reply = try {
                    response(id, ide(method, params))
                } catch (e: Exception) {
                    error(id, e.message ?: e.toString())
                }
                push(reply)
            }
            return
        }
        scope.launch {
            val sink = try {
                core()?.takeIf { it.isOpen }
            } catch (_: Exception) {
                null
            }
            if (sink == null) {
                if (id != null) push(error(id, "core not connected"))
                return@launch
            }
            sink.send(raw, push)
        }
    }

    /** Tells the board whether the core is reachable (web-ui shows a banner and refetches on reconnect). */
    fun pushConnection(connected: Boolean, crashed: Boolean = false, error: String? = null) {
        push(
            buildJsonObject {
                put("jsonrpc", "2.0")
                put("method", "connection")
                put(
                    "params",
                    buildJsonObject {
                        put("connected", connected)
                        if (crashed) put("crashed", true)
                        if (error != null) put("error", error)
                    },
                )
            }.toString(),
        )
    }

    /** A core notification or host notification (e.g. `host.prefillTask`) for the board. */
    fun pushFrame(frame: JsonObject) = push(frame.toString())

    private fun response(id: JsonElement, result: JsonElement) = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id)
        put("result", result)
    }.toString()

    private fun error(id: JsonElement, message: String) = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id)
        put("error", buildJsonObject { put("code", -32603); put("message", message) })
    }.toString()
}
