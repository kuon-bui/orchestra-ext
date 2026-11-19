package io.github.kuonbui.orchestra.core

import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.project.Project
import io.github.kuonbui.orchestra.settings.OrchestraSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import java.nio.file.Path

const val PLUGIN_ID = "io.github.kuonbui.orchestra"

/** The plugin's version (patched into plugin.xml from intellij/gradle.properties), sent as `clientVersion`. */
fun pluginVersion(): String = PluginManagerCore.getPlugin(PluginId.getId(PLUGIN_ID))?.version ?: "0.0.0"

/**
 * The project's connection to its Orchestra core (spec §5.4.2). All I/O runs off the EDT on [scope]; closing the
 * project closes this client's connection but never stops the core.
 */
@Service(Service.Level.PROJECT)
class CoreService(project: Project, scope: CoroutineScope) : Disposable {
    private val version = pluginVersion()
    private val supervisor = CoreSupervisor(
        repo = Path.of(project.basePath ?: System.getProperty("user.home")),
        clientName = ApplicationNamesInfo.getInstance().fullProductName,
        clientVersion = version,
        locateCore = { CoreLocator.locate(version)?.let { listOf(it.toString()) } },
        coreEnv = { OrchestraSettings.getInstance().coreEnv },
        scope = CoroutineScope(scope.coroutineContext + Dispatchers.IO),
    )

    val state: StateFlow<CoreState> get() = supervisor.state

    /** Set while the connected core is older than this plugin. */
    val olderCoreNotice: String? get() = supervisor.olderCoreNotice

    suspend fun connection(): CoreConnection = withContext(Dispatchers.IO) { supervisor.connection() }

    fun retry() = supervisor.retry()

    override fun dispose() = supervisor.dispose()

    companion object {
        fun getInstance(project: Project): CoreService = project.service()
    }
}
