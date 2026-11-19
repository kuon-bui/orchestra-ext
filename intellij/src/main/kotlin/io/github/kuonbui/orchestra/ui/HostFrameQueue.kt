package io.github.kuonbui.orchestra.ui

import kotlinx.serialization.json.JsonObject

/**
 * Host notifications for the board (`host.prefillTask`, reveals): held until the page has sent its first frame (its
 * script runs and can take them), then sent in order; sent at once while the page is up. A page reload holds them
 * again until the new page is ready.
 */
class HostFrameQueue(private val send: (JsonObject) -> Unit) {
    private val pending = mutableListOf<JsonObject>()
    private var ready = false

    @Synchronized
    fun post(frame: JsonObject) {
        if (ready) send(frame) else pending += frame
    }

    @Synchronized
    fun pageReady() {
        if (ready) return
        ready = true
        val frames = pending.toList()
        pending.clear()
        frames.forEach(send)
    }

    @Synchronized
    fun pageGone() {
        ready = false
    }
}
