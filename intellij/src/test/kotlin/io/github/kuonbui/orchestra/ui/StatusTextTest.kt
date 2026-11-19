package io.github.kuonbui.orchestra.ui

import io.github.kuonbui.orchestra.core.CoreState
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class StatusTextTest {
    @Test
    fun `shows running agents while connected, and the connection state otherwise`() {
        assertEquals("Orchestra", statusText(CoreState.Connected("0.3.0"), 0))
        assertEquals("Orchestra: 1 agent", statusText(CoreState.Connected("0.3.0"), 1))
        assertEquals("Orchestra: 3 agents", statusText(CoreState.Connected("0.3.0"), 3))
        assertEquals("Orchestra", statusText(CoreState.Idle, 0))
        assertEquals("Orchestra: Starting...", statusText(CoreState.Starting, 0))
        assertEquals("Orchestra: Reconnecting...", statusText(CoreState.Reconnecting(2), 0))
        assertEquals("Orchestra: core keeps crashing", statusText(CoreState.Crashing("x"), 0))
        assertEquals("Orchestra: core error", statusText(CoreState.Failed("x"), 0))
    }

    @Test
    fun `run counter follows run started and run ended`() {
        val runs = RunCounter()
        runs.onEvent("run.started", "r1")
        runs.onEvent("run.started", "r2")
        runs.onEvent("run.started", "r1")
        runs.onEvent("run.ended", "r2")
        runs.onEvent("task.state_changed", "r9")
        assertEquals(1, runs.count)
        runs.reset()
        assertEquals(0, runs.count)
    }
}
