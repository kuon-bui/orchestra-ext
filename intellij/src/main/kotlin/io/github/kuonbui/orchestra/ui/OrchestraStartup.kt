package io.github.kuonbui.orchestra.ui

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import io.github.kuonbui.orchestra.core.CoreService
import io.github.kuonbui.orchestra.notify.OrchestraNotifier
import java.nio.file.Files
import java.nio.file.Path

/**
 * On project open: start the notifier (it waits for a connection), and connect to the core right away in a repo that
 * uses Orchestra (`.orchestra/orchestra.config.json`, as VS Code's activation event). Elsewhere the core starts when
 * the board opens or an action needs it.
 */
class OrchestraStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        OrchestraNotifier.getInstance(project).start()
        val base = project.basePath ?: return
        if (Files.isRegularFile(Path.of(base, ".orchestra", "orchestra.config.json"))) CoreService.getInstance(project).start()
    }
}
