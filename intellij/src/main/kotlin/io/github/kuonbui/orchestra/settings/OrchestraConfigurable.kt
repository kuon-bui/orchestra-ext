package io.github.kuonbui.orchestra.settings

import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.options.BoundConfigurable
import com.intellij.openapi.ui.DialogPanel
import com.intellij.ui.dsl.builder.AlignX
import com.intellij.ui.dsl.builder.bindSelected
import com.intellij.ui.dsl.builder.bindText
import com.intellij.ui.dsl.builder.panel
import com.intellij.ui.dsl.builder.rows

/** Settings > Tools > Orchestra. */
class OrchestraConfigurable : BoundConfigurable("Orchestra") {
    private val settings get() = OrchestraSettings.getInstance()

    override fun createPanel(): DialogPanel = panel {
        row("Core path:") {
            textFieldWithBrowseButton(FileChooserDescriptorFactory.singleFile().withTitle("Orchestra Core"))
                .bindText({ settings.corePath }, { settings.corePath = it })
                .align(AlignX.FILL)
                .comment("Leave empty to use the core downloaded for this plugin version.")
        }
        row("Core environment:") {
            textArea()
                .rows(4)
                .bindText({ formatEnv(settings.coreEnv) }, { settings.coreEnv = parseEnv(it).toMutableMap() })
                .align(AlignX.FILL)
                .comment("One KEY=VALUE per line, added to the core's environment.")
        }
        row {
            checkBox("Show notifications").bindSelected({ settings.notifications }, { settings.notifications = it })
        }
    }

    companion object {
        fun formatEnv(env: Map<String, String>): String = env.entries.joinToString("\n") { "${it.key}=${it.value}" }

        fun parseEnv(text: String): Map<String, String> = text.lines()
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("#") && it.contains('=') }
            .associate { it.substringBefore('=').trim() to it.substringAfter('=') }
            .filterKeys { it.isNotEmpty() }
    }
}
