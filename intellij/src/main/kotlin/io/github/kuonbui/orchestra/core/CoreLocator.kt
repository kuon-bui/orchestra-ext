package io.github.kuonbui.orchestra.core

import io.github.kuonbui.orchestra.settings.OrchestraSettings
import java.nio.file.Files
import java.nio.file.Path

/**
 * Finds the core binary: the `corePath` setting, else the copy downloaded for this plugin version under
 * `<ORCHESTRA_HOME or ~/.orchestra>/core/<version>/<coreFileName>`, else null (downloading is P3.10).
 */
object CoreLocator {
    fun locate(pluginVersion: String): Path? {
        val settings = OrchestraSettings.getInstance()
        val home = settings.coreEnv["ORCHESTRA_HOME"] ?: System.getenv("ORCHESTRA_HOME")
        return locate(
            setting = settings.corePath,
            orchestraHome = home?.let(Path::of) ?: Path.of(System.getProperty("user.home"), ".orchestra"),
            version = pluginVersion,
            target = coreTarget(System.getProperty("os.name"), System.getProperty("os.arch")),
        )
    }

    fun locate(setting: String, orchestraHome: Path, version: String, target: String?, isFile: (Path) -> Boolean = Files::isRegularFile): Path? {
        if (setting.isNotBlank()) {
            val configured = Path.of(setting.trim())
            if (isFile(configured)) return configured
        }
        if (target == null) return null
        val downloaded = downloadedCorePath(orchestraHome, version, target)
        return downloaded.takeIf(isFile)
    }

    fun downloadedCorePath(orchestraHome: Path, version: String, target: String): Path =
        orchestraHome.resolve("core").resolve(version).resolve(coreFileName(target))
}
