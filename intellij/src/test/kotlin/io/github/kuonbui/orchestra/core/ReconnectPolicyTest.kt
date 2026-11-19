package io.github.kuonbui.orchestra.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ReconnectPolicyTest {
    private var clock = 0L
    private val policy = ReconnectPolicy { clock }

    private fun retry(delayMs: Long) = ReconnectPolicy.Decision.Retry(delayMs)

    @Test
    fun `steps 1,2,5,10,30 then stays at 30`() {
        val delays = (1..7).map {
            val d = policy.onDisconnected()
            clock += 2 * 60_000 // spaced out, so the 5-in-5-minutes cap never applies
            d
        }
        assertEquals(listOf(1_000L, 2_000L, 5_000L, 10_000L, 30_000L, 30_000L, 30_000L).map(::retry), delays)
    }

    @Test
    fun `does not reset after a short reconnect`() {
        assertEquals(retry(1_000), policy.onDisconnected())
        policy.onConnected()
        clock += 10_000
        assertEquals(retry(2_000), policy.onDisconnected())
    }

    @Test
    fun `resets after 30 s connected`() {
        assertEquals(retry(1_000), policy.onDisconnected())
        assertEquals(retry(2_000), policy.onDisconnected())
        policy.onConnected()
        clock += 30_000
        assertEquals(retry(1_000), policy.onDisconnected())
    }

    @Test
    fun `crashing after 5 retries in 5 minutes`() {
        repeat(5) {
            assertEquals(ReconnectPolicy.Decision.Retry::class, policy.onDisconnected()::class)
            clock += 10_000
        }
        assertEquals(ReconnectPolicy.Decision.Crashing, policy.onDisconnected())
    }

    @Test
    fun `old retries leave the window and reset forgets everything`() {
        repeat(5) { policy.onDisconnected() }
        clock += 5 * 60_000
        assertEquals(ReconnectPolicy.Decision.Retry::class, policy.onDisconnected()::class)

        repeat(4) { policy.onDisconnected() }
        assertEquals(ReconnectPolicy.Decision.Crashing, policy.onDisconnected())
        policy.reset()
        assertEquals(retry(1_000), policy.onDisconnected())
    }
}
