package io.github.kuonbui.orchestra.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.nio.file.Path

sealed interface CoreState {
    /** Nothing has asked for the core yet (a project that does not use Orchestra). */
    data object Idle : CoreState

    data object Starting : CoreState

    data class Connected(val coreVersion: String) : CoreState

    data class Reconnecting(val attempt: Int) : CoreState

    /** Restarted too often (5 in 5 minutes): stopped until [CoreSupervisor.retry]. */
    data class Crashing(val lastError: String) : CoreState

    data class Failed(val message: String) : CoreState
}

/**
 * The core could not be reached or started. [retryable] false (the user cancelled the download) stops the reconnect
 * loop until the user's Retry or Open Board.
 */
class CoreUnavailableException(message: String, val retryable: Boolean = true) : Exception(message)

/**
 * Connects to the repo's core, starting it when no live core answers, and keeps the connection up: the IntelliJ
 * counterpart of VS Code's CoreManager (packages/vscode/src/core-manager.ts). Free of IntelliJ APIs so it can be tested
 * against a real core; `CoreService` wires it to the project.
 *
 * - Reads `.orchestra/core.lock`; a lock with port 0 means another client is starting the core: wait for it.
 * - Otherwise starts `<core...> serve --repo <repo>` detached (it outlives the IDE) and waits up to [lockTimeoutMs].
 * - On a lost connection, reconnects per [ReconnectPolicy]; [CoreState.Crashing] stops that until [retry].
 * - Never stops the core: other IDE windows and running tasks may use it.
 */
class CoreSupervisor(
    private val repo: Path,
    private val clientName: String,
    private val clientVersion: String,
    /** The command that runs the core (`[core]`, or `[node, main.ts]` from source); null when none is found. */
    private val locateCore: suspend () -> List<String>?,
    private val coreEnv: () -> Map<String, String> = { emptyMap() },
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val lockTimeoutMs: Long = 15_000,
    private val pollMs: Long = 100,
    private val spawn: (command: List<String>, env: Map<String, String>, repo: Path) -> Unit = ::spawnDetached,
) {
    private val stateFlow = MutableStateFlow<CoreState>(CoreState.Idle)
    val state: StateFlow<CoreState> = stateFlow.asStateFlow()

    private val notificationsFlow = MutableSharedFlow<JsonObject>(extraBufferCapacity = 1024)

    /** Every notification frame (events) of whichever connection is current; outlives reconnects. */
    val notifications: SharedFlow<JsonObject> = notificationsFlow.asSharedFlow()

    private val policy = ReconnectPolicy(now)
    private val mutex = Mutex()

    @Volatile
    private var current: CoreConnection? = null

    @Volatile
    private var disposed = false
    /** The connection attempt in flight, shared by every caller of [connection] (set under [mutex]). */
    @Volatile
    private var inFlight: CompletableDeferred<CoreConnection>? = null

    @Volatile
    private var reconnectJob: Job? = null

    @Volatile
    private var lastError: String = ""

    @Volatile
    private var failedInARow = 0

    /** Set while connected to a core older than this client (shown once per connection by the caller). */
    @Volatile
    var olderCoreNotice: String? = null
        private set

    /**
     * The live connection, connecting (or starting the core) first when needed. Concurrent callers share one attempt
     * (as VS Code's `ensureConnected` does), so a failing download or spawn runs once, not once per caller.
     */
    suspend fun connection(): CoreConnection {
        current?.takeIf { it.isOpen }?.let { return it }
        (stateFlow.value as? CoreState.Crashing)?.let { throw CoreUnavailableException(it.lastError) }
        val (attempt, owner) = mutex.withLock {
            current?.takeIf { it.isOpen }?.let { return it }
            if (disposed) throw CoreUnavailableException("disposed")
            inFlight?.let { it to false } ?: (CompletableDeferred<CoreConnection>().also { inFlight = it } to true)
        }
        if (owner) runAttempt(attempt)
        return attempt.await()
    }

    /** The live connection, or the outcome of an attempt already in flight; never starts one. */
    suspend fun currentOrPending(): CoreConnection? {
        current?.takeIf { it.isOpen }?.let { return it }
        val attempt = inFlight ?: return null
        return try {
            attempt.await()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun runAttempt(attempt: CompletableDeferred<CoreConnection>) {
        stateFlow.compareAndSet(CoreState.Idle, CoreState.Starting)
        if (stateFlow.value is CoreState.Failed) stateFlow.value = CoreState.Starting
        try {
            val connection = connectOrSpawn()
            onConnected(connection)
            attempt.complete(connection)
        } catch (e: CancellationException) {
            attempt.completeExceptionally(CoreUnavailableException("The connection attempt was cancelled"))
            throw e
        } catch (e: Exception) {
            lastError = e.message ?: e.toString()
            if (reconnectJob?.isActive != true) stateFlow.value = CoreState.Failed(lastError)
            attempt.completeExceptionally(e)
        } finally {
            inFlight = null
        }
    }

    /** After [CoreState.Crashing] (or a failure): forget the restart history and connect again now. */
    fun retry() {
        if (disposed) return
        reconnectJob?.cancel()
        policy.reset()
        failedInARow = 0
        stateFlow.value = CoreState.Starting
        scope.launch {
            try {
                connection()
            } catch (_: Exception) {
                // state already says why
            }
        }
    }

    /** Closes this client's connection; the core keeps running. */
    fun dispose() {
        disposed = true
        reconnectJob?.cancel()
        current?.close()
        current = null
    }

    private fun onConnected(connection: CoreConnection) {
        current = connection
        failedInARow = 0
        policy.onConnected()
        olderCoreNotice = olderCoreNotice(connection.coreVersion, clientVersion)
        stateFlow.value = CoreState.Connected(connection.coreVersion)
        val forward = scope.launch {
            connection.notifications.collect { frame -> if (current === connection) notificationsFlow.emit(frame) }
        }
        scope.launch {
            connection.closed.first()
            // A SharedFlow never completes: stop forwarding this connection's frames once it is closed.
            forward.cancel()
            if (!disposed && current === connection) {
                current = null
                lastError = "the Orchestra core closed the connection"
                scheduleReconnect()
            }
        }
    }

    private fun scheduleReconnect() {
        if (disposed) return
        when (val decision = policy.onDisconnected()) {
            ReconnectPolicy.Decision.Crashing -> {
                stateFlow.value = CoreState.Crashing(
                    "The Orchestra core keeps crashing (5 restarts within 5 minutes) and is no longer restarted " +
                        "automatically. Last error: $lastError",
                )
            }
            is ReconnectPolicy.Decision.Retry -> {
                failedInARow++
                stateFlow.value = CoreState.Reconnecting(failedInARow)
                reconnectJob = scope.launch {
                    delay(decision.delayMs)
                    if (disposed || current?.isOpen == true) return@launch
                    try {
                        connection()
                    } catch (e: CoreUnavailableException) {
                        // A cancelled download stays stopped until the user's Retry or Open Board.
                        if (e.retryable) scheduleReconnect() else stateFlow.value = CoreState.Failed(e.message ?: "")
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        scheduleReconnect()
                    }
                }
            }
        }
    }

    private fun hello(): JsonObject = JsonObject(
        mapOf(
            "clientName" to JsonPrimitive(clientName),
            "clientVersion" to JsonPrimitive(clientVersion),
            "clientKind" to JsonPrimitive("ide"),
            "protocolVersion" to JsonPrimitive(1),
            "workspaceRoot" to JsonPrimitive(repo.toString()),
        ),
    )

    private suspend fun tryLock(): CoreConnection? {
        val lock = readCoreLock(repo) ?: return null
        return try {
            CoreConnection.open(lock.port, lock.token, hello())
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun connectOrSpawn(): CoreConnection {
        // Another client is starting the core: wait for its lock.
        if (isCoreStarting(repo)) waitFor { readCoreLock(repo) != null || !isCoreStarting(repo) }
        tryLock()?.let { return it }

        val command = locateCore()
            ?: throw CoreUnavailableException("Orchestra core not found. Set its path in Settings > Tools > Orchestra.")
        var spawnError: Exception? = null
        try {
            spawn(command + listOf("serve", "--repo", repo.toString()), coreEnv(), repo)
        } catch (e: Exception) {
            spawnError = e
        }
        spawnError?.let { throw CoreUnavailableException("Could not start the Orchestra core: ${it.message}") }

        val deadline = now() + lockTimeoutMs
        while (now() < deadline) {
            if (disposed) throw CoreUnavailableException("disposed")
            tryLock()?.let { return it }
            delay(pollMs)
        }
        throw CoreUnavailableException("Timed out after ${lockTimeoutMs}ms waiting for the Orchestra core to start")
    }

    private suspend fun waitFor(done: () -> Boolean) {
        val deadline = now() + lockTimeoutMs
        while (now() < deadline && !done()) delay(pollMs)
    }
}

/**
 * Starts the core so that it outlives the IDE: no output pipes back to us (a closed pipe would break the core's
 * stdout), output discarded (the core logs to `.orchestra`), stdin closed at once.
 */
fun spawnDetached(command: List<String>, env: Map<String, String>, repo: Path) {
    val builder = ProcessBuilder(command)
        .directory(repo.toFile())
        .redirectOutput(ProcessBuilder.Redirect.DISCARD)
        .redirectError(ProcessBuilder.Redirect.DISCARD)
    builder.environment().putAll(env)
    builder.start().outputStream.close()
}
