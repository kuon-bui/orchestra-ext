package io.github.kuonbui.orchestra.core

/**
 * The release target of the core for this OS and CPU (`os.name`, `os.arch`), or null when no core is built for it.
 * Targets: win32-x64, linux-x64, linux-arm64, darwin-x64, darwin-arm64.
 */
fun coreTarget(osName: String, osArch: String): String? {
    val os = when {
        osName.startsWith("Windows", ignoreCase = true) -> "win32"
        osName.startsWith("Mac", ignoreCase = true) || osName.startsWith("Darwin", ignoreCase = true) -> "darwin"
        osName.startsWith("Linux", ignoreCase = true) -> "linux"
        else -> return null
    }
    val arch = when (osArch.lowercase()) {
        "amd64", "x86_64", "x64" -> "x64"
        "aarch64", "arm64" -> "arm64"
        else -> return null
    }
    if (os == "win32" && arch != "x64") return null
    return "$os-$arch"
}

/** Release asset (and downloaded file) name of the core for [target]: `orchestra-core-<target>`, `.exe` on win32. */
fun coreFileName(target: String): String = "orchestra-core-$target" + if (target.startsWith("win32")) ".exe" else ""
