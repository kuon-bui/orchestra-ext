package io.github.kuonbui.orchestra.core

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import io.github.kuonbui.orchestra.settings.OrchestraSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.withContext
import java.nio.file.Path

const val PLUGIN_ID = "io.github.kuonbui.orchestra"

/**
 * The plugin's version (intellij/gradle.properties, also patched into plugin.xml), sent as `clientVersion`. Read from
 * a resource the build writes: `PluginManagerCore.getPlugin` is internal API in IntelliJ 2026.2.
 */
fun pluginVersion(): String = CoreService::class.java.getResourceAsStream("/orchestra-plugin.properties")
    ?.use { stream -> java.util.Properties().apply { load(stream) }.getProperty("version") }
    ?: "0.0.0"

/**
 * The project's connection to its Orchestra core (spec §5.4.2). All I/O runs off the EDT on [scope]; closing the
 * project closes this client's connection but never stops the core.
 */
@Service(Service.Level.PROJECT)
class CoreService(private val project: Project, private val scope: CoroutineScope) : Disposable {
    private val pluginVersion = pluginVersion()
    private val supervisor = CoreSupervisor(
        repo = Path.of(project.basePath ?: System.getProperty("user.home")),
        clientName = ApplicationNamesInfo.getInstance().fullProductName,
        clientVersion = pluginVersion,
        locateCore = {
            when (val found = CoreLocator.resolve(pluginVersion)) {
                is CoreLocator.Resolution.Found -> listOf(found.path.toString())
                is CoreLocator.Resolution.Download ->
                    listOf(downloadCoreWithProgress(project, found.asset, found.dest) { retry() }.toString())
                is CoreLocator.Resolution.Unavailable -> throw CoreUnavailableException(found.message)
            }
        },
        coreEnv = { OrchestraSettings.getInstance().coreEnv },
        scope = CoroutineScope(scope.coroutineContext + Dispatchers.IO),
    )

    val state: StateFlow<CoreState> get() = supervisor.state

    /** Core notification frames (`{"method":"event","params":<CoreEvent>}`), across reconnects. */
    val notifications: SharedFlow<JsonObject> get() = supervisor.notifications

    /**
     * The connection if one is up (or the outcome of an attempt in flight), without connecting: board frames use
     * this, so a failing core is not retried once per frame. [start], the actions and Retry connect.
     */
    suspend fun connectionOrNull(): CoreConnection? = withContext(Dispatchers.IO) { supervisor.currentOrPending() }

    /** One RPC over this plugin's connection (so the core records the action as coming from the IDE). */
    suspend fun call(method: String, params: JsonObject = JsonObject(emptyMap())): JsonElement = connection().call(method, params)

    val coreVersion: String? get() = (state.value as? CoreState.Connected)?.coreVersion

    val version: String get() = pluginVersion

    /** Set while the connected core is older than this plugin. */
    val olderCoreNotice: String? get() = supervisor.olderCoreNotice

    suspend fun connection(): CoreConnection = withContext(Dispatchers.IO) { supervisor.connection() }

    fun retry(): Unit = supervisor.retry()

    /** Connects (starting the core if needed) in the background; the state flow reports the outcome. */
    fun start() {
        launch {
            try {
                connection()
            } catch (_: Exception) {
                // the state flow says why
            }
        }
    }

    /** Runs [block] off the EDT for as long as the project is open. */
    fun launch(block: suspend CoroutineScope.() -> Unit): Job = scope.launch(Dispatchers.IO, block = block)

    override fun dispose() = supervisor.dispose()

    companion object {
        fun getInstance(project: Project): CoreService = project.service()
    }
}
