package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindowManager
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The project's board: opens the tool window and delivers host notifications (`host.prefillTask`, reveals) to the
 * page through a [HostFrameQueue], so they survive the tool window not being created yet or the page still loading.
 */
@Service(Service.Level.PROJECT)
class BoardHost(private val project: Project) {
    @Volatile
    private var panel: BoardPanel? = null

    val queue = HostFrameQueue { frame -> panel?.pushFrame(frame) }

    fun attach(panel: BoardPanel) {
        this.panel = panel
    }

    fun detach(panel: BoardPanel) {
        if (this.panel === panel) {
            this.panel = null
            queue.pageGone()
        }
    }

    /** True when the Orchestra tool window is on screen. */
    fun isVisible(): Boolean = ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW_ID)?.isVisible == true

    /** Shows the board (creating it if needed) and sends [frame] once the page is ready. */
    fun post(frame: JsonObject, focus: Boolean = true) {
        queue.post(frame)
        show(focus)
    }

    /** Brings the board forward on a task and view, like VS Code's reveal (a `ui.reveal_requested` event). */
    fun reveal(taskId: String, view: String) = post(
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("method", "event")
            put(
                "params",
                buildJsonObject {
                    put("seq", 0)
                    put("taskId", taskId)
                    put("type", "ui.reveal_requested")
                    put("ts", System.currentTimeMillis())
                    put("payload", buildJsonObject { put("taskId", taskId); put("view", view) })
                },
            )
        },
    )

    fun show(focus: Boolean = true) {
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val window = ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW_ID) ?: return@invokeLater
            if (focus) window.activate(null) else window.show()
        }
    }

    companion object {
        fun getInstance(project: Project): BoardHost = project.service()
    }
}
