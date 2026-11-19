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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/** Downloads in progress by destination: projects that need the same core share one download. */
private val downloads = ConcurrentHashMap<Path, CompletableDeferred<Path>>()

/**
 * Downloads the core in a background task with progress and Cancel (spec §5.4.3). On failure (not on cancel) a
 * notification offers Retry and Open Settings. Returns the core path, or throws [CoreUnavailableException]; a cancel
 * is not retryable, so the reconnect loop leaves it until the user's Retry or Open Board.
 */
suspend fun downloadCoreWithProgress(project: Project, asset: CoreAsset, dest: Path, retry: () -> Unit): Path {
    val mine = CompletableDeferred<Path>()
    val done = downloads.putIfAbsent(dest, mine) ?: mine
    // Another project is downloading the same core (a second Files.move would fail while the first one runs it).
    if (done !== mine) return done.await()
    done.invokeOnCompletion { downloads.remove(dest, done) }
    val indicatorRef = AtomicReference<ProgressIndicator?>()
    ApplicationManager.getApplication().invokeLater {
        if (project.isDisposed) {
            done.completeExceptionally(CoreUnavailableException("The project was closed before the core was downloaded"))
            return@invokeLater
        }
        ProgressManager.getInstance().run(
            object : Task.Backgroundable(project, "Downloading the Orchestra core", true) {
                override fun run(indicator: ProgressIndicator) {
                    indicatorRef.set(indicator)
                    indicator.isIndeterminate = false
                    var received = 0L
                    try {
                        val path = CoreDownloader().download(
                            asset,
                            dest,
                            cancelled = { indicator.isCanceled || done.isCompleted },
                            progress = { n ->
                                received += n
                                indicator.fraction = (received.toDouble() / asset.size).coerceIn(0.0, 1.0)
                                indicator.text2 = "${received / (1024 * 1024)} of ${asset.size / (1024 * 1024)} MB"
                            },
                        )
                        done.complete(path)
                    } catch (_: DownloadCancelledException) {
                        done.completeExceptionally(
                            CoreUnavailableException("The Orchestra core download was cancelled", retryable = false),
                        )
                    } catch (e: Exception) {
                        notifyFailure(project, e.message ?: e.toString(), retry)
                        done.completeExceptionally(CoreUnavailableException(e.message ?: e.toString()))
                    }
                }
            },
        )
    }
    try {
        return done.await()
    } catch (e: CancellationException) {
        // The caller went away (project closed): stop the download too.
        done.completeExceptionally(CoreUnavailableException("The Orchestra core download was cancelled", retryable = false))
        indicatorRef.get()?.cancel()
        throw e
    }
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
