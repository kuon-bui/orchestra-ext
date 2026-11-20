package io.github.kuonbui.orchestra.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

/** One release asset of the core: where to get it and what it must hash to. */
data class CoreAsset(val url: String, val sha256: String, val size: Long)

/**
 * The checksum table a release build embeds (`/orchestra/core-checksums.json`, written by scripts/core-checksums.mjs
 * from the release's own files). The plugin trusts only this table, never a SHA256SUMS fetched at run time. A dev build
 * has no table (or an empty one) and never downloads.
 */
data class CoreChecksums(val version: String, val targets: Map<String, CoreAsset>) {
    companion object {
        const val RESOURCE = "/orchestra/core-checksums.json"

        fun load(read: () -> String? = ::readResource): CoreChecksums? = read()?.let(::parse)

        fun parse(text: String): CoreChecksums? = try {
            val root = Json.parseToJsonElement(text) as? JsonObject
            val version = (root?.get("version") as? JsonPrimitive)?.content
            val targets = (root?.get("targets") as? JsonObject).orEmpty().mapNotNull { (target, value) ->
                val o = value as? JsonObject ?: return@mapNotNull null
                val url = (o["url"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@mapNotNull null
                val sha = (o["sha256"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@mapNotNull null
                val size = (o["size"] as? JsonPrimitive)?.longOrNull ?: return@mapNotNull null
                target to CoreAsset(url, sha.lowercase(), size)
            }.toMap()
            if (version == null || targets.isEmpty()) null else CoreChecksums(version, targets)
        } catch (_: Exception) {
            null
        }

        private fun readResource(): String? =
            CoreChecksums::class.java.getResourceAsStream(RESOURCE)?.use { it.readAllBytes().decodeToString() }
    }
}
