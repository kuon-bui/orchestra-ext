package io.github.kuonbui.orchestra.core

import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import io.github.kuonbui.orchestra.settings.OrchestraConfigurable
import kotlinx.coroutines.CompletableDeferred
import java.nio.file.Path

/**
 * Downloads the core in a background task with progress and Cancel (spec §5.4.3). On failure (not on cancel) a
 * notification offers Retry and Open Settings. Returns the core path, or throws [CoreUnavailableException].
 */
suspend fun downloadCoreWithProgress(project: Project, asset: CoreAsset, dest: Path, retry: () -> Unit): Path {
    val done = CompletableDeferred<Path>()
    ApplicationManager.getApplication().invokeLater {
        ProgressManager.getInstance().run(
            object : Task.Backgroundable(project, "Downloading the Orchestra core", true) {
                override fun run(indicator: ProgressIndicator) {
                    indicator.isIndeterminate = false
                    var received = 0L
                    try {
                        val path = CoreDownloader().download(
                            asset,
                            dest,
                            cancelled = { indicator.isCanceled },
                            progress = { n ->
                                received += n
                                indicator.fraction = (received.toDouble() / asset.size).coerceIn(0.0, 1.0)
                                indicator.text2 = "${received / (1024 * 1024)} of ${asset.size / (1024 * 1024)} MB"
                            },
                        )
                        done.complete(path)
                    } catch (_: DownloadCancelledException) {
                        done.completeExceptionally(CoreUnavailableException("The Orchestra core download was cancelled"))
                    } catch (e: Exception) {
                        notifyFailure(project, e.message ?: e.toString(), retry)
                        done.completeExceptionally(CoreUnavailableException(e.message ?: e.toString()))
                    }
                }
            },
        )
    }
    return done.await()
}

private fun notifyFailure(project: Project, message: String, retry: () -> Unit) {
    NotificationGroupManager.getInstance().getNotificationGroup("Orchestra")
        .createNotification("Orchestra: could not download the core", StringUtil.escapeXmlEntities(message), NotificationType.ERROR)
        .addAction(NotificationAction.createSimpleExpiring("Retry") { retry() })
        .addAction(
            NotificationAction.createSimpleExpiring("Open Settings") {
                ShowSettingsUtil.getInstance().showSettingsDialog(project, OrchestraConfigurable::class.java)
            },
        )
        .notify(project)
}
