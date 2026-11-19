package io.github.kuonbui.orchestra.ide

import com.intellij.diff.DiffManager
import com.intellij.diff.requests.DiffRequest
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.LocalFileSystem
import io.github.kuonbui.orchestra.ui.isDarkTheme
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.nio.file.Path

const val NOTIFICATION_GROUP = "Orchestra"

private val LOG = Logger.getInstance(IdeHandlers::class.java)

/**
 * The board's `ide.*` requests (web-ui `IdeMethods`): open a file, open a native diff, notify, give the editor
 * context, retry a core that stopped after crashing. [readAtRef] is the core's `file.readAtRef`.
 */
class IdeHandlers(
    private val project: Project,
    readAtRef: suspend (ref: String, path: String) -> String,
    private val retryCore: () -> Boolean,
    showDiff: (Project, DiffRequest) -> Unit = { p, r -> DiffManager.getInstance().showDiff(p, r) },
    log: (String) -> Unit = { LOG.info(it) },
) {
    private val diffs = DiffOpener(project, readAtRef, showDiff, log)

    suspend fun handle(method: String, params: JsonObject): JsonElement = when (method) {
        "ide.openFile" -> {
            openFile(params.string("path") ?: error("ide.openFile needs a path"), params.int("line"))
            JsonNull
        }
        "ide.openDiff" -> {
            diffs.open(
                path = params.string("path") ?: error("ide.openDiff needs a path"),
                leftRef = params.string("leftRef") ?: "HEAD",
                // An empty rightRef is the working tree, as in VS Code (readAtRef reads the file on disk).
                rightRef = params.string("rightRef").orEmpty(),
                title = params.string("title"),
            )
            JsonNull
        }
        "ide.notify" -> {
            val type = when (params.string("level")) {
                "error" -> NotificationType.ERROR
                "warn" -> NotificationType.WARNING
                else -> NotificationType.INFORMATION
            }
            NotificationGroupManager.getInstance().getNotificationGroup(NOTIFICATION_GROUP)
                .createNotification(StringUtil.escapeXmlEntities(params.string("message").orEmpty()), type)
                .notify(project)
            JsonNull
        }
        "ide.getContext" -> context()
        "ide.retryCore" -> buildJsonObject { put("retried", retryCore()) }
        else -> error("Unknown IDE command \"$method\"")
    }

    private fun openFile(path: String, line: Int?) {
        val base = project.basePath?.let(Path::of)
        val file = Path.of(path).let { if (it.isAbsolute || base == null) it else base.resolve(it) }
        // Not ModalityState.any(): the VFS refresh and navigation change the model, so they wait for a write-safe context.
        onEdt(ModalityState.nonModal()) {
            val vf = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(file) ?: error("no such file: $path")
            OpenFileDescriptor(project, vf, ((line ?: 1) - 1).coerceAtLeast(0), 0).navigate(true)
        }
    }

    private fun context(): JsonObject {
        val selected = onEdt { FileEditorManager.getInstance(project).selectedTextEditor?.selectionModel?.selectedText }
        return buildJsonObject {
            put("workspaceRoot", project.basePath)
            put("theme", if (isDarkTheme()) "dark" else "light")
            put("language", "en")
            if (selected != null) put("selectedCode", selected)
        }
    }

    private fun <T> onEdt(modality: ModalityState = ModalityState.any(), block: () -> T): T {
        val app = ApplicationManager.getApplication()
        if (app.isDispatchThread) return block()
        var result: Result<T>? = null
        app.invokeAndWait({ result = runCatching(block) }, modality)
        return result!!.getOrThrow()
    }
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
