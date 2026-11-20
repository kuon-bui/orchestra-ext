package io.github.kuonbui.orchestra.actions

import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.EDT
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.dsl.builder.panel
import io.github.kuonbui.orchestra.core.CoreService
import io.github.kuonbui.orchestra.core.CoreState
import io.github.kuonbui.orchestra.ide.NOTIFICATION_GROUP
import io.github.kuonbui.orchestra.ui.BoardHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import javax.swing.JComponent

/** Base for Orchestra actions: need a project, update off the EDT, work while indexing. */
abstract class OrchestraAction : AnAction(), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        perform(e.project ?: return, e)
    }

    abstract fun perform(project: Project, e: AnActionEvent)
}

private fun notify(project: Project, type: NotificationType, message: String) {
    NotificationGroupManager.getInstance().getNotificationGroup(NOTIFICATION_GROUP)
        .createNotification(StringUtil.escapeXmlEntities(message), type)
        .notify(project)
}

/** Opens the board; after the core kept crashing this is also the manual retry (as VS Code's Open Board). */
class OpenBoardAction : OrchestraAction() {
    override fun perform(project: Project, e: AnActionEvent) {
        val core = CoreService.getInstance(project)
        if (core.state.value is CoreState.Crashing || core.state.value is CoreState.Failed) core.retry() else core.start()
        BoardHost.getInstance(project).show()
    }
}

/** Opens the board on an empty create form. */
class NewTaskAction : OrchestraAction() {
    override fun perform(project: Project, e: AnActionEvent) {
        CoreService.getInstance(project).start()
        BoardHost.getInstance(project).post(prefillFrame(""))
    }
}

/** Opens the create form with the selection (or the cursor line), its file and lines. */
class NewTaskFromSelectionAction : OrchestraAction() {
    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null && e.getData(CommonDataKeys.EDITOR) != null
    }

    override fun perform(project: Project, e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val file = e.getData(CommonDataKeys.VIRTUAL_FILE)
        val selection = editor.selectionModel
        val document = editor.document
        val start = document.getLineNumber(selection.selectionStart)
        var end = document.getLineNumber(selection.selectionEnd)
        // A selection that ends at the start of a line does not include that line.
        if (selection.hasSelection() && end > start && document.getLineStartOffset(end) == selection.selectionEnd) end--
        val description = selectionDescription(
            relPath = relativePath(project, file),
            startLine = start,
            endLine = end,
            languageId = file?.extension,
            text = if (selection.hasSelection()) selection.selectedText else null,
        )
        CoreService.getInstance(project).start()
        BoardHost.getInstance(project).post(prefillFrame(description))
    }

    private fun relativePath(project: Project, file: VirtualFile?): String {
        if (file == null) return "(untitled)"
        val base = project.basePath?.let { com.intellij.openapi.vfs.LocalFileSystem.getInstance().findFileByPath(it) }
        return base?.let { VfsUtilCore.getRelativePath(file, it) } ?: file.path
    }
}

/** Checks every configured agent (for `claude` this may start the one-time Claude Code download). */
class CheckAgentsAction : OrchestraAction() {
    override fun perform(project: Project, e: AnActionEvent) {
        val core = CoreService.getInstance(project)
        core.launch {
            try {
                val agents = (core.call("agents.list") as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
                val lines = agents.map { agent ->
                    val id = (agent["id"] as JsonPrimitive).content
                    val health = core.call("agents.check", JsonObject(mapOf("agentId" to JsonPrimitive(id)))) as? JsonObject
                    val ready = (health?.get("ready") as? JsonPrimitive)?.booleanOrNull == true
                    val detail = (health?.get("detail") as? JsonPrimitive)?.content
                    "$id: ${if (ready) "ready" else detail ?: "not ready"}"
                }
                notify(project, NotificationType.INFORMATION, "Orchestra: ${agents.size} agent(s) configured. ${lines.joinToString("; ")}")
            } catch (ex: Exception) {
                notify(project, NotificationType.ERROR, "Orchestra: Failed to check agents: ${ex.message ?: ex}")
            }
        }
    }
}

abstract class ChatAssistantsAction(private val disconnect: Boolean) : OrchestraAction() {
    override fun perform(project: Project, e: AnActionEvent) {
        val core = CoreService.getInstance(project)
        core.launch {
            ChatAssistantsFlow(
                call = { method, params -> core.call(method, params) },
                coreVersion = { core.coreVersion },
                pluginVersion = core.version,
                ui = IdeChatAssistantsUi(project),
            ).run(disconnect)
        }
    }
}

class ConnectChatAssistantsAction : ChatAssistantsAction(disconnect = false)

class DisconnectChatAssistantsAction : ChatAssistantsAction(disconnect = true)

private class IdeChatAssistantsUi(private val project: Project) : ChatAssistantsUi {
    override suspend fun pickHosts(choices: List<ChatHostChoice>, disconnect: Boolean): List<String>? =
        withContext(Dispatchers.EDT) {
            val dialog = HostsDialog(project, choices, disconnect)
            if (dialog.showAndGet()) dialog.selected() else null
        }

    override suspend fun showDiff(path: String, before: String, after: String) = withContext(Dispatchers.EDT) {
        val type = FileTypeManager.getInstance().getFileTypeByFileName(path.substringAfterLast('/'))
        val factory = DiffContentFactory.getInstance()
        DiffManager.getInstance().showDiff(
            project,
            SimpleDiffRequest("$path (Orchestra)", factory.create(project, before, type), factory.create(project, after, type), "Current", "After Orchestra"),
        )
    }

    override suspend fun confirm(message: String, detail: String): Boolean = withContext(Dispatchers.EDT) {
        Messages.showOkCancelDialog(project, detail, message, "Apply", "Cancel", Messages.getQuestionIcon()) == Messages.OK
    }

    override suspend fun info(message: String) = notify(project, NotificationType.INFORMATION, message)

    override suspend fun error(message: String) = notify(project, NotificationType.ERROR, message)
}

private class HostsDialog(project: Project, private val choices: List<ChatHostChoice>, disconnect: Boolean) : DialogWrapper(project) {
    private val boxes = choices.map { JBCheckBox(it.label, it.preselected).apply { toolTipText = it.detail } }

    init {
        title = if (disconnect) "Orchestra: Disconnect Chat Assistants" else "Orchestra: Connect Chat Assistants"
        init()
    }

    override fun createCenterPanel(): JComponent = panel {
        row { label("Chat assistants to set up in this repository:") }
        choices.forEachIndexed { i, choice ->
            row { cell(boxes[i]).comment(choice.detail) }
        }
    }

    fun selected(): List<String> = choices.filterIndexed { i, _ -> boxes[i].isSelected }.map { it.id }
}
