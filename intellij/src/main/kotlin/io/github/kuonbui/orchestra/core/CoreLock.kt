package io.github.kuonbui.orchestra.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import java.nio.file.Files
import java.nio.file.Path

/** `.orchestra/core.lock` as the core writes it (packages/core/src/rpc/lock.ts). */
data class CoreLock(
    val port: Int,
    val token: String,
    val pid: Long,
    val coreVersion: String,
    val protocolVersion: Int,
    val startedAt: Long,
)

fun coreLockPath(repo: Path): Path = repo.resolve(".orchestra").resolve("core.lock")

/**
 * The lock of a core that is listening, or null when the file is missing or malformed, or `port` is 0 (a core is
 * still starting: the caller waits and reads again).
 */
fun readCoreLock(repo: Path): CoreLock? {
    val file = coreLockPath(repo)
    if (!Files.isRegularFile(file)) return null
    return try {
        val o = Json.parseToJsonElement(Files.readString(file)).jsonObject
        fun str(k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
        fun num(k: String) = (o[k] as? JsonPrimitive)?.takeIf { !it.isString }
        val port = num("port")?.intOrNull ?: return null
        val token = str("token") ?: return null
        val pid = num("pid")?.longOrNull ?: return null
        val protocolVersion = num("protocolVersion")?.intOrNull ?: return null
        if (port <= 0) return null
        CoreLock(port, token, pid, str("coreVersion") ?: "", protocolVersion, num("startedAt")?.longOrNull ?: 0)
    } catch (_: Exception) {
        null
    }
}

/** Whether a lock file exists that says a core is starting (port 0). */
internal fun isCoreStarting(repo: Path): Boolean {
    val file = coreLockPath(repo)
    if (!Files.isRegularFile(file)) return false
    return try {
        val o = Json.parseToJsonElement(Files.readString(file)) as? JsonObject ?: return false
        (o["port"] as? JsonPrimitive)?.intOrNull == 0
    } catch (_: Exception) {
        false
    }
}
