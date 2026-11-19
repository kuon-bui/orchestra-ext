package io.github.kuonbui.orchestra.core

import io.github.kuonbui.orchestra.settings.OrchestraSettings
import java.nio.file.Files
import java.nio.file.Path

/**
 * Finds the core binary (spec §5.4.2/§5.4.3): the `corePath` setting, else the copy downloaded for this plugin version
 * under `<ORCHESTRA_HOME or ~/.orchestra>/core/<version>/<coreFileName>`, else a download when this is a release build
 * with an entry for this machine. A dev build (no embedded checksum table) never downloads.
 */
object CoreLocator {
    sealed interface Resolution {
        data class Found(val path: Path) : Resolution

        /** A release build without the core yet: download [asset] to [dest]. */
        data class Download(val asset: CoreAsset, val dest: Path) : Resolution

        data class Unavailable(val message: String) : Resolution
    }

    /** [resolve] for this machine, its settings and the embedded table. */
    fun resolve(pluginVersion: String): Resolution {
        val settings = OrchestraSettings.getInstance()
        val home = settings.coreEnv["ORCHESTRA_HOME"] ?: System.getenv("ORCHESTRA_HOME")
        return resolve(
            setting = settings.corePath,
            orchestraHome = home?.let(Path::of) ?: Path.of(System.getProperty("user.home"), ".orchestra"),
            version = pluginVersion,
            target = coreTarget(System.getProperty("os.name"), System.getProperty("os.arch")),
            checksums = CoreChecksums.load(),
        )
    }

    fun resolve(
        setting: String,
        orchestraHome: Path,
        version: String,
        target: String?,
        checksums: CoreChecksums?,
        isFile: (Path) -> Boolean = Files::isRegularFile,
    ): Resolution {
        locate(setting, orchestraHome, version, target, isFile)?.let { return Resolution.Found(it) }
        if (checksums == null) return Resolution.Unavailable("Set the Orchestra core path in Settings | Tools | Orchestra")
        if (target == null) {
            return Resolution.Unavailable(
                "No Orchestra core is built for this machine. Set the core path in Settings | Tools | Orchestra",
            )
        }
        val asset = checksums.targets[target]
            ?: return Resolution.Unavailable(
                "This plugin build has no Orchestra core for $target. Set the core path in Settings | Tools | Orchestra",
            )
        return Resolution.Download(asset, downloadedCorePath(orchestraHome, version, target))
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
