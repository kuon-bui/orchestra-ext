package io.github.kuonbui.orchestra.core

/**
 * When to reconnect after the core connection is lost, as VS Code's CoreManager does (P2.18, P2.19 R2): backoff
 * 1/2/5/10/30 s staying at 30 s; the step resets only after a connection stayed up 30 s; at most 5 attempts in any
 * 5 minutes, then [Decision.Crashing] until [reset] (the user's Retry).
 */
class ReconnectPolicy(private val now: () -> Long) {
    sealed interface Decision {
        data class Retry(val delayMs: Long) : Decision

        data object Crashing : Decision
    }

    companion object {
        val STEPS_MS = listOf(1_000L, 2_000L, 5_000L, 10_000L, 30_000L)
        const val STABLE_MS = 30_000L
        const val MAX_ATTEMPTS = 5
        const val WINDOW_MS = 5 * 60_000L
    }

    private var step = 0
    private var connectedAt: Long? = null
    private val attempts = ArrayDeque<Long>()

    @Synchronized
    fun onConnected() {
        connectedAt = now()
    }

    /** Called when the connection is lost and after each failed attempt: the next attempt, or stop. */
    @Synchronized
    fun onDisconnected(): Decision {
        val t = now()
        connectedAt?.let { if (t - it >= STABLE_MS) step = 0 }
        connectedAt = null
        while (attempts.isNotEmpty() && t - attempts.first() >= WINDOW_MS) attempts.removeFirst()
        if (attempts.size >= MAX_ATTEMPTS) return Decision.Crashing
        attempts.addLast(t)
        val delay = STEPS_MS[minOf(step, STEPS_MS.lastIndex)]
        step++
        return Decision.Retry(delay)
    }

    /** Forgets past attempts and the backoff step (after a manual retry). */
    @Synchronized
    fun reset() {
        step = 0
        connectedAt = null
        attempts.clear()
    }
}
