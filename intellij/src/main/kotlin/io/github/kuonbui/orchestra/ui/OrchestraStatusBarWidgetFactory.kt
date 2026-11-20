package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.StatusBarWidget
import com.intellij.openapi.wm.StatusBarWidgetFactory
import com.intellij.util.Consumer
import io.github.kuonbui.orchestra.core.CoreService
import io.github.kuonbui.orchestra.core.CoreState
import io.github.kuonbui.orchestra.notify.OrchestraNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import java.awt.Component
import java.awt.event.MouseEvent

private const val WIDGET_ID = "io.github.kuonbui.orchestra.status"

/** Status bar: running agents and the connection state. A click opens the board, or retries a crashing core. */
class OrchestraStatusBarWidgetFactory : StatusBarWidgetFactory {
    override fun getId(): String = WIDGET_ID

    override fun getDisplayName(): String = "Orchestra"

    override fun createWidget(project: Project): StatusBarWidget = OrchestraStatusBarWidget(project)
}

private class OrchestraStatusBarWidget(private val project: Project) : StatusBarWidget, StatusBarWidget.TextPresentation {
    private val core = CoreService.getInstance(project)
    private val notifier = OrchestraNotifier.getInstance(project)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun ID(): String = WIDGET_ID

    override fun getPresentation(): StatusBarWidget.WidgetPresentation = this

    override fun install(statusBar: StatusBar) {
        scope.launch {
            combine(core.state, notifier.running) { _, _ -> }.collect {
                ApplicationManager.getApplication().invokeLater { statusBar.updateWidget(WIDGET_ID) }
            }
        }
    }

    override fun getText(): String = statusText(core.state.value, notifier.running.value)

    override fun getAlignment(): Float = Component.CENTER_ALIGNMENT

    override fun getTooltipText(): String = when (val state = core.state.value) {
        is CoreState.Crashing -> "${state.lastError}\n\nClick to retry."
        is CoreState.Failed -> "${state.message}\n\nCheck Settings > Tools > Orchestra."
        is CoreState.Reconnecting -> "Orchestra: lost the connection to the core, reconnecting"
        else -> "Orchestra: multi-agent coordination. Click to open the board."
    }

    override fun getClickConsumer(): Consumer<MouseEvent> = Consumer {
        if (core.state.value is CoreState.Crashing || core.state.value is CoreState.Failed) core.retry()
        BoardHost.getInstance(project).show()
    }

    override fun dispose() = scope.cancel()
}
