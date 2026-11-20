package io.github.kuonbui.orchestra.ui

import io.github.kuonbui.orchestra.core.CoreState

/** Status bar text: running agents while connected, otherwise the connection state (as VS Code's status bar). */
fun statusText(state: CoreState, runningAgents: Int): String = when (state) {
    is CoreState.Connected -> when (runningAgents) {
        0 -> "Orchestra"
        1 -> "Orchestra: 1 agent"
        else -> "Orchestra: $runningAgents agents"
    }
    CoreState.Idle -> "Orchestra"
    CoreState.Starting -> "Orchestra: Starting..."
    is CoreState.Reconnecting -> "Orchestra: Reconnecting..."
    is CoreState.Crashing -> "Orchestra: core keeps crashing"
    is CoreState.Failed -> "Orchestra: core error"
}

/** Runs between `run.started` and `run.ended`. */
class RunCounter {
    private val runs = mutableSetOf<String>()

    val count: Int @Synchronized get() = runs.size

    @Synchronized
    fun onEvent(type: String, runId: String?) {
        if (runId == null) return
        when (type) {
            "run.started" -> runs += runId
            "run.ended" -> runs -= runId
        }
    }

    @Synchronized
    fun reset() = runs.clear()
}
