package io.github.kuonbui.orchestra.ide

import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.DiffRequest
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.Project

/**
 * Opens a native diff of `path` between two git refs (the board's "Open diff"): reads both sides through the core's
 * `file.readAtRef`, then shows them with syntax highlighting chosen by file name. After the diff is shown it logs
 * `Orchestra: opened diff <path> <leftRef>..<rightRef>` to idea.log: G3 greps that line as evidence (spec §5.7).
 */
class DiffOpener(
    private val project: Project,
    private val readAtRef: suspend (ref: String, path: String) -> String,
    private val show: (Project, DiffRequest) -> Unit = { p, r -> DiffManager.getInstance().showDiff(p, r) },
    private val log: (String) -> Unit,
) {
    suspend fun open(path: String, leftRef: String, rightRef: String, title: String?) {
        // A file added after leftRef (or deleted by rightRef) cannot be read on that side: show it as empty, as VS
        // Code's orchestra-git provider does. Only when neither side can be read is the diff refused.
        val left = runCatching { readAtRef(leftRef, path) }
        val right = runCatching { readAtRef(rightRef, path) }
        if (left.isFailure && right.isFailure) throw left.exceptionOrNull()!!
        val leftText = left.getOrDefault("")
        val rightText = right.getOrDefault("")
        val fileType = FileTypeManager.getInstance().getFileTypeByFileName(path.substringAfterLast('/'))
        val factory = DiffContentFactory.getInstance()
        ApplicationManager.getApplication().invokeLater({
            if (project.isDisposed) return@invokeLater
            val request = SimpleDiffRequest(
                title ?: "$path ($leftRef ↔ $rightRef)",
                factory.create(project, leftText, fileType),
                factory.create(project, rightText, fileType),
                leftRef,
                rightRef,
            )
            show(project, request)
            log("Orchestra: opened diff $path $leftRef..$rightRef")
        }, ModalityState.nonModal())
    }
}
