package io.github.kuonbui.orchestra.notify

import com.intellij.notification.Notification
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import io.github.kuonbui.orchestra.core.CoreService
import io.github.kuonbui.orchestra.core.CoreState
import io.github.kuonbui.orchestra.ide.NOTIFICATION_GROUP
import io.github.kuonbui.orchestra.settings.OrchestraSettings
import io.github.kuonbui.orchestra.ui.BoardHost
import io.github.kuonbui.orchestra.ui.RunCounter
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native notifications for the project (spec §5.4.5), from the core's events whether or not the board is open:
 * [NotificationRules] decides, this shows IntelliJ balloons whose buttons answer through the plugin's connection.
 * Also counts running agents for the status bar and warns once per core version when the core is older.
 */
private val LOG = Logger.getInstance(OrchestraNotifier::class.java)

@Service(Service.Level.PROJECT)
class OrchestraNotifier(private val project: Project, scope: CoroutineScope) : Disposable {
    private val scope = CoroutineScope(scope.coroutineContext + Dispatchers.Default)
    private val core = CoreService.getInstance(project)
    private val started = AtomicBoolean(false)
    private val warnedOlder = mutableSetOf<String>()
    private val runs = RunCounter()
    private val runningFlow = MutableStateFlow(0)

    /** Agents running now (`run.started` without `run.ended`). */
    val running: StateFlow<Int> = runningFlow

    private val rules = NotificationRules(
        ui = ::show,
        call = { method, params -> core.call(method, params) },
        reveal = { taskId, view -> BoardHost.getInstance(project).reveal(taskId, view) },
        ctx = {
            NotificationRules.Ctx(
                ideFocused = ApplicationManager.getApplication().isActive,
                boardVisible = BoardHost.getInstance(project).isVisible(),
                enabled = OrchestraSettings.getInstance().notifications,
            )
        },
        startedAt = System.currentTimeMillis(),
    )

    fun start() {
        if (!started.compareAndSet(false, true)) return
        scope.launch {
            core.notifications.collect { frame ->
                if ((frame["method"] as? JsonPrimitive)?.content != "event") return@collect
                val event = frame["params"] as? JsonObject ?: return@collect
                val type = (event["type"] as? JsonPrimitive)?.content.orEmpty()
                val runId = (event["runId"] as? JsonPrimitive)?.content
                    ?: ((event["payload"] as? JsonObject)?.get("runId") as? JsonPrimitive)?.content
                runs.onEvent(type, runId)
                runningFlow.value = runs.count
                rules.onEvent(event)?.let { action -> scope.launch { action() } }
            }
        }
        scope.launch {
            core.state.collect { state ->
                if (state !is CoreState.Connected) {
                    runs.reset()
                    runningFlow.value = 0
                    return@collect
                }
                val notice = core.olderCoreNotice ?: return@collect
                if (warnedOlder.add(state.coreVersion)) notify(NotificationType.WARNING, notice, emptyList())
            }
        }
    }

    /** Shows a balloon and waits for one of its buttons; null when it expires or is closed. */
    private suspend fun show(level: NotificationRules.Level, message: String, items: List<String>): String? {
        val type = when (level) {
            NotificationRules.Level.INFO -> NotificationType.INFORMATION
            NotificationRules.Level.WARN -> NotificationType.WARNING
            NotificationRules.Level.ERROR -> NotificationType.ERROR
        }
        val clicked = CompletableDeferred<String?>()
        val notification = notify(type, message, items) { clicked.complete(it) }
        notification.whenExpired { clicked.complete(null) }
        return if (items.isEmpty()) null else clicked.await()
    }

    private fun notify(type: NotificationType, message: String, items: List<String>, onClick: (String) -> Unit = {}): Notification {
        val notification = NotificationGroupManager.getInstance().getNotificationGroup(NOTIFICATION_GROUP)
            // Notification content is HTML; agent text must not become markup.
            .createNotification(StringUtil.escapeXmlEntities(message), type)
        for (label in items) notification.addAction(NotificationAction.createSimpleExpiring(label) { onClick(label) })
        notification.notify(project)
        LOG.info("Orchestra: notified ${type.name.lowercase()}: $message")
        return notification
    }

    override fun dispose() = rules.dispose()

    companion object {
        fun getInstance(project: Project): OrchestraNotifier = project.service()
    }
}
