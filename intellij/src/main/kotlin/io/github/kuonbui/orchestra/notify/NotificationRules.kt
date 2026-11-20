package io.github.kuonbui.orchestra.notify

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.math.BigDecimal
import java.util.concurrent.ConcurrentHashMap

private const val OPEN_BOARD = "Open Board"
private const val APPROVE_PLAN = "Approve Plan"

/** The core turns allow_always into allow once, so it is not offered. */
private val OFFERED_KINDS = setOf("allow_once", "reject_once", "reject")

/** Longest agent-controlled string shown in a notification. */
private const val MAX_SHOWN = 200

/**
 * Agent-controlled text (task title, subtask key, tool, command, path) for a notification: markdown link syntax is
 * neutralised (`[`/`]` become `(`/`)`) and the text is capped at 200 characters.
 */
fun shown(text: String): String {
    val safe = text.replace('[', '(').replace(']', ')')
    return if (safe.length > MAX_SHOWN) safe.take(MAX_SHOWN - 1) + "…" else safe
}

/**
 * When Orchestra needs the user (a permission request, a plan to approve, a task to review, a failed or blocked
 * subtask, a task paused on its budget), what to show and what each button does. A port of VS Code's
 * NotificationController (packages/vscode/src/notifications.ts, P2.16–P2.18), without the IDE: [onEvent] decides
 * synchronously (replays, dedupe, suppression) and returns the action to run, which shows through [ui] (returns the
 * clicked button, or null) and answers through [call] (the plugin's own core connection, so the core records the
 * decision as coming from the IDE).
 */
class NotificationRules(
    private val ui: suspend (level: Level, message: String, items: List<String>) -> String?,
    private val call: suspend (method: String, params: JsonObject) -> JsonElement,
    private val reveal: suspend (taskId: String, view: String) -> Unit,
    private val ctx: () -> Ctx,
    private val startedAt: Long,
) {
    enum class Level { INFO, WARN, ERROR }

    /** Notifications off, or the user is already looking at the board in a focused IDE: show nothing. */
    data class Ctx(val ideFocused: Boolean, val boardVisible: Boolean, val enabled: Boolean)

    private val titles = ConcurrentHashMap<String, String>()
    private val notifiedRequests = mutableSetOf<String>()
    private val resolvedRequests = ConcurrentHashMap.newKeySet<String>()
    private val activeStates = mutableSetOf<String>()
    private var maxSeq = 0L

    @Volatile
    private var disposed = false

    fun dispose() {
        disposed = true
    }

    /** The action for a core event (`CoreEvent` as JSON), or null when there is nothing to show. */
    @Synchronized
    fun onEvent(event: JsonObject): (suspend () -> Unit)? {
        if (disposed) return null
        // Replays (a board asking for history over the shared connection, a seq gap) must not toast old requests.
        val seq = event.long("seq")
        if (seq != null && seq > 0) {
            if (seq <= maxSeq) return null
            maxSeq = seq
        }
        val ts = event.long("ts")
        if (ts != null && ts < startedAt) return null
        val action = when (event.string("type")) {
            "permission.resolved" -> {
                event.obj("payload").string("requestId")?.let(resolvedRequests::add)
                null
            }
            "permission.requested" -> onPermissionRequested(event)
            "task.state_changed" -> onTaskState(event)
            "subtask.state_changed" -> onSubtaskState(event)
            else -> null
        } ?: return null
        // Never let a notification problem escape to the event loop.
        return {
            try {
                action()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun shouldShow(): Boolean {
        val c = ctx()
        return c.enabled && !(c.ideFocused && c.boardVisible)
    }

    /** True the first time an id/state pair is seen; it re-arms once the item leaves that state. */
    private fun enterState(id: String, from: String?, to: String): Boolean {
        if (from != null) activeStates.remove("$id:$from")
        return activeStates.add("$id:$to")
    }

    private fun onPermissionRequested(event: JsonObject): (suspend () -> Unit)? {
        val payload = event.obj("payload")
        val requestId = payload.string("requestId") ?: return null
        val taskId = event.string("taskId") ?: return null
        if (!notifiedRequests.add(requestId)) return null
        if (!shouldShow()) return null

        val tool = shown(payload.string("tool") ?: "A tool")
        val detail = payload.obj("detail")
        // Never just the tool title when the agent said what it runs or touches: the user must not approve blind.
        val target = commandOf(detail)?.let(::shown) ?: shown(pathOf(detail) ?: tool)
        val byLabel = LinkedHashMap<String, String>()
        for (o in (payload["options"] as? JsonArray).orEmpty()) {
            val option = o as? JsonObject ?: continue
            val name = option.string("name") ?: continue
            val optionId = option.string("optionId") ?: continue
            if (option.string("kind") in OFFERED_KINDS) byLabel.putIfAbsent(name, optionId)
        }
        return {
            val choice = ui(Level.WARN, "Orchestra: $tool wants to run `$target`", byLabel.keys.toList() + OPEN_BOARD)
            if (!disposed && choice != null) {
                if (choice == OPEN_BOARD) {
                    open(taskId, "board")
                } else {
                    byLabel[choice]?.let { optionId -> respond(requestId, optionId) }
                }
            }
        }
    }

    private suspend fun respond(requestId: String, optionId: String) {
        if (requestId in resolvedRequests) {
            ui(Level.INFO, "Orchestra: this request was already answered", emptyList())
            return
        }
        try {
            call("permission.respond", params("requestId" to requestId, "optionId" to optionId))
        } catch (e: Exception) {
            ui(Level.ERROR, "Orchestra: could not answer the request: ${e.message ?: e}", emptyList())
        }
    }

    private fun onTaskState(event: JsonObject): (suspend () -> Unit)? {
        val payload = event.obj("payload")
        val to = payload.string("to") ?: return null
        val taskId = event.string("taskId") ?: return null
        if (!enterState(taskId, payload.string("from"), to) || !shouldShow()) return null
        return when (to) {
            "awaiting_plan_approval" -> suspend {
                val title = titleOf(taskId)
                val choice = ui(Level.INFO, "Orchestra: the plan for \"$title\" is ready", listOf(APPROVE_PLAN, OPEN_BOARD))
                if (!disposed) {
                    when (choice) {
                        APPROVE_PLAN -> approvePlan(taskId, title)
                        OPEN_BOARD -> open(taskId, "plan")
                    }
                }
            }
            "awaiting_user_review" -> suspend {
                val title = titleOf(taskId)
                // No merge button: that decision needs the diff.
                val choice = ui(Level.INFO, "Orchestra: \"$title\" is ready for review", listOf(OPEN_BOARD))
                if (!disposed && choice == OPEN_BOARD) open(taskId, "diff")
            }
            "paused" -> {
                // A user pause needs no notice. A budget pause offers only Open Board: the new budget is set there.
                val budget = budgetPauseText(payload) ?: return null
                suspend {
                    val title = titleOf(taskId)
                    val choice = ui(Level.WARN, "Orchestra: \"$title\" paused: budget exceeded ($budget)", listOf(OPEN_BOARD))
                    if (!disposed && choice == OPEN_BOARD) open(taskId, "board")
                }
            }
            else -> null
        }
    }

    private fun onSubtaskState(event: JsonObject): (suspend () -> Unit)? {
        val payload = event.obj("payload")
        val to = payload.string("to") ?: return null
        val taskId = event.string("taskId") ?: return null
        val id = payload.string("subtaskId") ?: "$taskId/${payload.string("key").orEmpty()}"
        val first = enterState(id, payload.string("from"), to)
        if (!first || (to != "failed" && to != "blocked") || !shouldShow()) return null
        val key = shown(payload.string("key") ?: id)
        // Retry, Skip and Reassign live on the board.
        return {
            val choice = ui(Level.WARN, "Orchestra: subtask $key $to", listOf(OPEN_BOARD))
            if (!disposed && choice == OPEN_BOARD) open(taskId, "board")
        }
    }

    private suspend fun approvePlan(taskId: String, title: String) {
        try {
            val detail = call("task.get", params("taskId" to taskId)) as? JsonObject ?: JsonObject(emptyMap())
            if (detail.obj("task").string("state") != "awaiting_plan_approval") {
                ui(Level.INFO, "Orchestra: the plan for \"$title\" is no longer waiting for approval", emptyList())
                return
            }
            val plans = (detail["plans"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
            val proposed = plans.filter { it.string("status") == "proposed" }
            val version = (proposed.ifEmpty { plans }).mapNotNull { (it["version"] as? JsonPrimitive)?.intOrNull }.maxOrNull()
            if (version == null) {
                ui(Level.ERROR, "Orchestra: the plan for \"$title\" has no version to approve", emptyList())
                return
            }
            call("plan.approve", JsonObject(mapOf("taskId" to JsonPrimitive(taskId), "version" to JsonPrimitive(version))))
            ui(Level.INFO, "Orchestra: approved the plan for \"$title\"", emptyList())
        } catch (e: Exception) {
            ui(Level.ERROR, "Orchestra: could not approve the plan: ${e.message ?: e}", emptyList())
        }
    }

    private suspend fun open(taskId: String, view: String) {
        try {
            reveal(taskId, view)
        } catch (e: Exception) {
            ui(Level.ERROR, "Orchestra: could not open the board: ${e.message ?: e}", emptyList())
        }
    }

    /** Task title, looked up once per task; the task id when the lookup fails. */
    private suspend fun titleOf(taskId: String): String {
        titles[taskId]?.let { return it }
        try {
            val detail = call("task.get", params("taskId" to taskId)) as? JsonObject
            val raw = detail?.obj("task")?.string("title")
            if (raw != null) {
                val title = shown(raw)
                titles[taskId] = title
                return title
            }
        } catch (_: Exception) {
            // fall through to the id
        }
        return taskId
    }
}

private fun params(vararg pairs: Pair<String, String>) = JsonObject(pairs.associate { it.first to JsonPrimitive(it.second) })

private fun JsonObject.string(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotEmpty() }?.content

private fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

private fun JsonObject.obj(key: String): JsonObject = this[key] as? JsonObject ?: JsonObject(emptyMap())

private fun JsonArray?.orEmpty(): List<JsonElement> = this ?: emptyList()

private fun number(o: JsonObject, key: String): Double? =
    (o[key] as? JsonPrimitive)?.takeIf { !it.isString && it !is JsonNull }?.doubleOrNull?.takeIf { it.isFinite() }

/** A command as the core reads it: `command` (or `rawInput.command`), a string or an argv array, plus `args`. */
private fun commandOf(detail: JsonObject): String? {
    val raw = detail.obj("rawInput")
    val command = detail["command"] ?: raw["command"]
    val args = ((detail["args"] as? JsonArray) ?: (raw["args"] as? JsonArray)).orEmpty().map { it.text() }
    return when {
        command is JsonPrimitive && command.isString && command.content.isNotEmpty() -> (listOf(command.content) + args).joinToString(" ")
        command is JsonArray && command.isNotEmpty() -> (command.map { it.text() } + args).joinToString(" ")
        else -> null
    }
}

private fun JsonElement.text(): String = (this as? JsonPrimitive)?.content ?: toString()

/** The path of a file tool call: `path`, or the first of the ACP `locations`. */
private fun pathOf(detail: JsonObject): String? =
    detail.string("path") ?: ((detail["locations"] as? JsonArray)?.firstOrNull() as? JsonObject)?.string("path")

/** An amount in the budget metric's own unit, as on the board: `$5.88`, `12000 tokens`, `620 s`. */
private fun budgetAmount(metric: String, n: Double): String = when (metric) {
    "usd" -> {
        // Cents as usual; a sub-cent amount keeps its digits ($0.015, not a misleading $0.01).
        val cents = n * 100
        if (kotlin.math.abs(cents - Math.round(cents)) < 1e-9) {
            "$" + String.format(java.util.Locale.ROOT, "%.2f", n)
        } else {
            "$" + BigDecimal(n).setScale(6, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()
        }
    }
    "tokens" -> "${plain(n)} tokens"
    else -> "${plain(n)} s"
}

private fun plain(n: Double): String = if (n == Math.floor(n) && !n.isInfinite()) n.toLong().toString() else n.toString()

/** `$5.88 of $5.00` for a budget pause; null for any other pause. */
private fun budgetPauseText(payload: JsonObject): String? {
    val reason = payload.string("reason")
    val metric = payload.string("metric") ?: reason?.let { Regex("^budget_exceeded:\\s*(\\w+)").find(it)?.groupValues?.get(1) }
        ?: return null
    val current = number(payload, "current")
    val limit = number(payload, "limit")
    if (current == null || limit == null) return "$metric limit reached"
    return "${budgetAmount(metric, current)} of ${budgetAmount(metric, limit)}"
}
