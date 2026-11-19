package io.github.kuonbui.orchestra.core

/** Where the board's frames go: the core connection ([CoreConnection]), or a fake in tests. */
interface FrameSink {
    val isOpen: Boolean

    /** Sends a board frame; the answer to a request comes back through [onReply] with the board's id. */
    fun send(rawFrame: String, onReply: (String) -> Unit)
}
