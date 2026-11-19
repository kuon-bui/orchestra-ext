package io.github.kuonbui.orchestra.core

/** Compares x.y.z versions numerically; a pre-release or build suffix is ignored, missing parts count as 0. */
fun compareVersions(a: String, b: String): Int {
    fun parts(v: String) = v.trim().split('-', '+').first().split('.').map { it.toIntOrNull() ?: 0 }
    val pa = parts(a)
    val pb = parts(b)
    for (i in 0 until maxOf(pa.size, pb.size)) {
        val d = pa.getOrElse(i) { 0 } - pb.getOrElse(i) { 0 }
        if (d != 0) return d.coerceIn(-1, 1)
    }
    return 0
}

/**
 * What to tell the user when the shared core (maybe started by another IDE with an older bundle) is older than this
 * plugin, so newer RPCs may answer MethodNotFound. Null when the core is as new or newer. Same text as VS Code's.
 */
fun olderCoreNotice(core: String, client: String): String? =
    if (compareVersions(core, client) >= 0) {
        null
    } else {
        "Orchestra core v$core is older than this plugin, some features are unavailable. Close the other IDE " +
            "windows on this repo (or let the core go idle) and reopen the board to start the newer core."
    }
