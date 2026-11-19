package io.github.kuonbui.orchestra.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.future.await
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.net.URI
import java.net.http.HttpClient
import java.net.http.WebSocket
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** A JSON-RPC error answer from the core (`code` is the JSON-RPC code, e.g. -32601 MethodNotFound). */
class CoreRpcException(val code: Int, message: String, val data: JsonElement? = null) : Exception(message)

/**
 * One WebSocket connection to the core (`ws://127.0.0.1:<port>/rpc`), after `hello` and `events.subscribe`.
 * [call] is for the plugin's own requests; [send] forwards a board frame and hands back the answer, rewriting only the
 * id so board ids never collide with the plugin's. Notifications (frames without an id) go to [notifications].
 */
class CoreConnection private constructor(private val socket: WebSocketHolder) : FrameSink {
    private val nextId = AtomicLong(1)
    private val pending = ConcurrentHashMap<String, (JsonObject) -> Unit>()
    private val notificationsFlow = MutableSharedFlow<JsonObject>(extraBufferCapacity = 1024)
    private val closedFlow = MutableSharedFlow<Unit>(replay = 1)
    private val isClosed = AtomicBoolean(false)

    val notifications: SharedFlow<JsonObject> = notificationsFlow.asSharedFlow()

    /** Emits once when the socket closes or fails; replayed to late collectors. */
    val closed: SharedFlow<Unit> = closedFlow.asSharedFlow()

    /** Core version from `hello`. */
    var coreVersion: String = ""
        private set

    override val isOpen: Boolean get() = !isClosed.get()

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        /** Opens the socket and sends `hello` (with [token]) and `events.subscribe`; throws if either fails. */
        suspend fun open(
            port: Int,
            token: String,
            hello: JsonObject,
            timeoutMs: Long = 10_000,
        ): CoreConnection {
            val holder = WebSocketHolder()
            val connection = CoreConnection(holder)
            holder.onText = connection::onFrame
            holder.onClose = connection::markClosed
            val ws = HttpClient.newBuilder().connectTimeout(Duration.ofMillis(timeoutMs)).build()
                .newWebSocketBuilder()
                .connectTimeout(Duration.ofMillis(timeoutMs))
                .buildAsync(URI.create("ws://127.0.0.1:$port/rpc"), holder)
                .await()
            holder.ws = ws
            try {
                val helloParams = JsonObject(hello + ("token" to JsonPrimitive(token)))
                val result = withTimeout(timeoutMs) { connection.call("hello", helloParams) }
                connection.coreVersion = ((result as? JsonObject)?.get("coreVersion") as? JsonPrimitive)?.content ?: ""
                // The core pushes events only to connections that subscribed.
                withTimeout(timeoutMs) { connection.call("events.subscribe", JsonObject(emptyMap())) }
            } catch (e: Exception) {
                connection.close()
                throw e
            }
            return connection
        }
    }

    suspend fun call(method: String, params: JsonObject = JsonObject(emptyMap())): JsonElement {
        val id = "p${nextId.getAndIncrement()}"
        val answer = CompletableDeferred<JsonObject>()
        // Registered before the open check, so a close in between still answers it (with the close's error).
        pending[id] = { answer.complete(it) }
        if (!isOpen) {
            pending.remove(id)
            throw CoreRpcException(-32603, "core not connected")
        }
        val frame = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }
        try {
            socket.send(frame.toString()).await()
        } catch (e: Exception) {
            pending.remove(id)
            throw CoreRpcException(-32603, "core not connected: ${e.message}")
        }
        val reply = answer.await()
        val error = reply["error"] as? JsonObject
        if (error != null) {
            throw CoreRpcException(
                (error["code"] as? JsonPrimitive)?.intOrNull ?: -32603,
                (error["message"] as? JsonPrimitive)?.content ?: "RPC error",
                error["data"],
            )
        }
        return reply["result"] ?: JsonNull
    }

    /**
     * Forwards a board frame. A request (with an id) is sent with a connection-unique id and its answer comes back
     * through [onReply] with the board's id restored; a frame without an id is sent as is. A frame that cannot be
     * sent is answered with a `core not connected` error.
     */
    override fun send(rawFrame: String, onReply: (String) -> Unit) {
        val frame = try {
            json.parseToJsonElement(rawFrame).jsonObject
        } catch (_: Exception) {
            return
        }
        val boardId = frame["id"]
        if (boardId == null || boardId is JsonNull) {
            socket.send(rawFrame)
            return
        }
        val id = "b${nextId.getAndIncrement()}"
        pending[id] = { reply -> onReply(JsonObject(reply + ("id" to boardId)).toString()) }
        val failed = { message: String ->
            pending.remove(id)
            onReply(errorFrame(boardId, message))
        }
        if (!isOpen) {
            failed("core not connected")
            return
        }
        socket.send(JsonObject(frame + ("id" to JsonPrimitive(id))).toString()).whenComplete { _, err ->
            if (err != null) failed("core not connected: ${err.message}")
        }
    }

    fun close() {
        try {
            socket.ws?.sendClose(WebSocket.NORMAL_CLOSURE, "")
        } catch (_: Exception) {
            // ignore
        }
        socket.ws?.abort()
        markClosed()
    }

    private fun onFrame(text: String) {
        val frame = try {
            json.parseToJsonElement(text).jsonObject
        } catch (_: Exception) {
            return
        }
        val id = (frame["id"] as? JsonPrimitive)?.content
        if (id != null && ("result" in frame || "error" in frame)) {
            pending.remove(id)?.invoke(frame)
            return
        }
        if (frame["method"] != null) notificationsFlow.tryEmit(frame)
    }

    private fun markClosed() {
        if (!isClosed.compareAndSet(false, true)) return
        val gone = buildJsonObject { put("code", -32603); put("message", "core connection closed") }
        for (key in pending.keys.toList()) {
            pending.remove(key)?.invoke(buildJsonObject { put("id", key); put("error", gone) })
        }
        closedFlow.tryEmit(Unit)
    }

    private fun errorFrame(id: JsonElement, message: String): String = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id)
        put("error", buildJsonObject { put("code", -32603); put("message", message) })
    }.toString()

    /** Listener plus serialized sends: java.net.http.WebSocket allows one outstanding send at a time. */
    private class WebSocketHolder : WebSocket.Listener {
        @Volatile
        var ws: WebSocket? = null
        var onText: (String) -> Unit = {}
        var onClose: () -> Unit = {}
        private val buffer = StringBuilder()
        private var sendChain: CompletableFuture<*> = CompletableFuture.completedFuture(null)

        @Synchronized
        fun send(text: String): CompletableFuture<*> {
            val socket = ws ?: return CompletableFuture.failedFuture<Unit>(IllegalStateException("not open"))
            val next = sendChain.handle { _, _ -> null }.thenCompose { socket.sendText(text, true) }
            sendChain = next
            return next
        }

        override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*>? {
            buffer.append(data)
            if (last) {
                val text = buffer.toString()
                buffer.setLength(0)
                onText(text)
            }
            webSocket.request(1)
            return null
        }

        override fun onClose(webSocket: WebSocket, statusCode: Int, reason: String): CompletionStage<*>? {
            onClose()
            return null
        }

        override fun onError(webSocket: WebSocket, error: Throwable) {
            onClose()
        }
    }
}
