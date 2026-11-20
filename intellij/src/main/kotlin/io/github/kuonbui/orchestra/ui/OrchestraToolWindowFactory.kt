package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.components.JBLabel
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.jcef.JBCefApp
import com.intellij.util.ui.JBUI
import javax.swing.SwingConstants

/** The "Orchestra" tool window: the board, or how to enable JCEF when the IDE runs without it. */
class OrchestraToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val component = if (JBCefApp.isSupported()) {
            BoardPanel(project, toolWindow.disposable).component
        } else {
            JBLabel(
                "<html>The Orchestra board needs JCEF (the embedded browser), which this IDE runs without.<br><br>" +
                    "Enable it: Help | Find Action | <b>Choose Boot Java Runtime for the IDE</b>, pick a runtime " +
                    "with JCEF, and restart the IDE.</html>",
                SwingConstants.CENTER,
            ).apply { border = JBUI.Borders.empty(16) }
        }
        val content = ContentFactory.getInstance().createContent(component, "", false)
        toolWindow.contentManager.addContent(content)
    }
}
