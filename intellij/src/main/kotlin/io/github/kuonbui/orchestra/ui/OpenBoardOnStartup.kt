package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.wm.ToolWindowManager

const val TOOL_WINDOW_ID = "Orchestra"

/**
 * Sandbox runs (`./gradlew runIde`, the G3 driver) open the board as soon as the project opens, so JCEF starts and
 * its page is reachable over CDP. Off unless `-Dorchestra.openBoardOnStartup=true`.
 */
class OpenBoardOnStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        if (System.getProperty("orchestra.openBoardOnStartup") != "true") return
        val manager = ToolWindowManager.getInstance(project)
        manager.invokeLater { manager.getToolWindow(TOOL_WINDOW_ID)?.activate(null) }
    }
}
