package io.github.kuonbui.orchestra.notify

import io.github.kuonbui.orchestra.notify.NotificationRules.Level
import io.github.kuonbui.orchestra.settings.OrchestraSettings
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Nested
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

/** Port of packages/vscode/test/notifications.test.ts: same cases, same expectations. */
class NotificationRulesTest {
    data class Shown(val level: Level, val message: String, val items: List<String>)

    data class Call(val method: String, val params: JsonObject)

    companion object {
        private var seq = 0L

        fun option(id: String, name: String, kind: String) = buildJsonObject {
            put("optionId", id)
            put("name", name)
            put("kind", kind)
        }

        val ALLOW = option("allow", "Allow once", "allow_once")
        val ALWAYS = option("allow_always", "Always allow in this task", "allow_always")
        val REJECT = option("reject", "Reject", "reject_once")

        fun ev(type: String, taskId: String?, payload: JsonObject, ts: Long = System.currentTimeMillis()) = buildJsonObject {
            put("seq", ++seq)
            put("taskId", taskId?.let(::JsonPrimitive) ?: JsonNull)
            put("type", type)
            put("ts", ts)
            put("payload", payload)
        }

        fun obj(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(
            pairs.associate { (k, v) ->
                k to when (v) {
                    null -> JsonNull
                    is JsonElement -> v
                    is String -> JsonPrimitive(v)
                    is Number -> JsonPrimitive(v)
                    is Boolean -> JsonPrimitive(v)
                    else -> error("unsupported $v")
                }
            },
        )

        fun permissionRequested(requestId: String, detail: JsonObject? = null, tool: String = "Bash") = ev(
            "permission.requested",
            "t1",
            obj("requestId" to requestId, "tool" to tool, "detail" to detail, "options" to JsonArray(listOf(ALLOW, ALWAYS, REJECT))),
        )

        fun taskState(taskId: String, from: String, to: String) = ev("task.state_changed", taskId, obj("from" to from, "to" to to))

        fun subtaskState(taskId: String, key: String, from: String, to: String) =
            ev("subtask.state_changed", taskId, obj("subtaskId" to "$taskId-$key", "key" to key, "from" to from, "to" to to))

        fun withTs(event: JsonObject, ts: Long) = JsonObject(event + ("ts" to JsonPrimitive(ts)))

        fun budgetPaused(taskId: String, metric: String, current: Number, limit: Number) = ev(
            "task.state_changed",
            taskId,
            obj(
                "from" to "running",
                "to" to "paused",
                "pausedFrom" to "running",
                "reason" to "budget_exceeded: $metric",
                "metric" to metric,
                "current" to current,
                "limit" to limit,
            ),
        )
    }

    class Harness(
        private val title: String = "Add login",
        private val taskStateValue: () -> String = { "awaiting_plan_approval" },
        private val plans: JsonArray = buildJsonArray {
            add(obj("version" to 1, "status" to "superseded"))
            add(obj("version" to 2, "status" to "proposed"))
        },
        private val callImpl: ((String, JsonObject) -> JsonElement)? = null,
        var boardVisible: Boolean = false,
    ) {
        val shown = mutableListOf<Shown>()
        val calls = mutableListOf<Call>()
        val reveals = mutableListOf<Pair<String, String>>()
        var pick: ((Shown) -> String?)? = null
        var ui: (suspend (Shown) -> String?)? = null
        var focused = false
        var enabled = true
        private val jobs = mutableListOf<Job>()
        private val scope = CoroutineScope(Dispatchers.Unconfined)

        val rules = NotificationRules(
            ui = { level, message, items ->
                val entry = Shown(level, message, items)
                val custom = ui
                if (custom != null) {
                    custom(entry)
                } else {
                    shown += entry
                    pick?.invoke(entry)
                }
            },
            call = { method, params ->
                calls += Call(method, params)
                callImpl?.invoke(method, params) ?: if (method == "task.get") {
                    obj(
                        "task" to obj("id" to params["taskId"], "title" to title, "state" to taskStateValue()),
                        "plans" to plans,
                    )
                } else {
                    JsonNull
                }
            },
            reveal = { taskId, view -> reveals += taskId to view },
            ctx = { NotificationRules.Ctx(ideFocused = focused, boardVisible = boardVisible, enabled = enabled) },
            startedAt = System.currentTimeMillis() - 1,
        )

        fun emit(event: JsonObject) {
            rules.onEvent(event)?.let { action -> jobs += scope.launch { action() } }
        }

        fun flush() = runBlocking { withTimeout(5_000) { jobs.toList().forEach { it.join() } } }

        fun rpc(method: String) = calls.filter { it.method == method }
    }

    @Nested
    inner class PermissionRequests {
        @Test
        fun `offers allow-reject options plus Open Board, never allow_always`() {
            val t = Harness()
            t.emit(permissionRequested("p1", obj("command" to "pnpm test")))
            t.flush()
            assertEquals(listOf(Shown(Level.WARN, "Orchestra: Bash wants to run `pnpm test`", listOf("Allow once", "Reject", "Open Board"))), t.shown)
        }

        @Test
        fun `describes the target by command, then path, then tool name`() {
            val t = Harness()
            t.emit(permissionRequested("p1", obj("path" to "src/a.ts"), "Write"))
            t.emit(permissionRequested("p2", null, "Fetch"))
            t.flush()
            assertEquals(
                listOf("Orchestra: Write wants to run `src/a.ts`", "Orchestra: Fetch wants to run `Fetch`"),
                t.shown.map { it.message },
            )
        }

        @Test
        fun `clicking an option sends permission respond with its optionId`() {
            val t = Harness()
            t.pick = { "Allow once" }
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(listOf(Call("permission.respond", obj("requestId" to "p1", "optionId" to "allow"))), t.rpc("permission.respond"))
        }

        @Test
        fun `clicking Reject sends the reject optionId`() {
            val t = Harness()
            t.pick = { "Reject" }
            t.emit(permissionRequested("p1", obj("command" to "rm -rf x")))
            t.flush()
            assertEquals(obj("requestId" to "p1", "optionId" to "reject"), t.rpc("permission.respond").first().params)
        }

        @Test
        fun `Open Board reveals the board on that task and sends no RPC`() {
            val t = Harness()
            t.pick = { "Open Board" }
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(listOf("t1" to "board"), t.reveals)
            assertTrue(t.rpc("permission.respond").isEmpty())
        }

        @Test
        fun `does not call RPC when the request was resolved before the click`() {
            val t = Harness()
            val click = CompletableDeferred<String?>()
            t.ui = { entry ->
                t.shown += entry
                if (entry.level == Level.WARN) click.await() else null
            }
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.emit(ev("permission.resolved", "t1", obj("requestId" to "p1", "decision" to "reject", "decidedBy" to "timeout")))
            click.complete("Allow once")
            t.flush()
            assertTrue(t.rpc("permission.respond").isEmpty())
            assertEquals(Shown(Level.INFO, "Orchestra: this request was already answered", emptyList()), t.shown.last())
        }

        @Test
        fun `shows an error and does not throw when permission respond fails`() {
            val t = Harness(callImpl = { method, _ ->
                if (method == "permission.respond") error("Not connected to Orchestra core")
                JsonNull
            })
            t.pick = { "Allow once" }
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(Level.ERROR, t.shown.last().level)
            assertTrue(t.shown.last().message.contains("Not connected to Orchestra core"))
        }
    }

    @Nested
    inner class PlanReady {
        @Test
        fun `announces the plan with the task title and Approve Plan - Open Board`() {
            val t = Harness()
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(listOf(Shown(Level.INFO, "Orchestra: the plan for \"Add login\" is ready", listOf("Approve Plan", "Open Board"))), t.shown)
        }

        @Test
        fun `Approve Plan reads task get then approves the proposed plan version`() {
            val t = Harness()
            t.pick = { if ("Approve Plan" in it.items) "Approve Plan" else null }
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(listOf("task.get", "task.get", "plan.approve"), t.calls.map { it.method })
            assertEquals(obj("taskId" to "t1", "version" to 2), t.calls[2].params)
        }

        @Test
        fun `does not approve when the task is no longer awaiting plan approval`() {
            var state = "awaiting_plan_approval"
            val t = Harness(
                taskStateValue = { state },
                plans = buildJsonArray { add(obj("version" to 2, "status" to "approved")) },
            )
            t.pick = {
                state = "running"
                "Approve Plan"
            }
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertTrue(t.rpc("plan.approve").isEmpty())
            assertEquals(Level.INFO, t.shown.last().level)
            assertTrue(t.shown.last().message.contains("no longer waiting"))
        }

        @Test
        fun `shows an error and does not throw when plan approve fails`() {
            val t = Harness(callImpl = { method, params ->
                when (method) {
                    "plan.approve" -> error("boom")
                    "task.get" -> obj(
                        "task" to obj("id" to params["taskId"], "title" to "Add login", "state" to "awaiting_plan_approval"),
                        "plans" to buildJsonArray { add(obj("version" to 1, "status" to "proposed")) },
                    )
                    else -> JsonNull
                }
            })
            t.pick = { "Approve Plan" }
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(Level.ERROR, t.shown.last().level)
            assertTrue(t.shown.last().message.contains("boom"))
        }

        @Test
        fun `Open Board reveals the plan view of that task`() {
            val t = Harness()
            t.pick = { "Open Board" }
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(listOf("t1" to "plan"), t.reveals)
        }

        @Test
        fun `falls back to the task id when the title lookup fails`() {
            val t = Harness(callImpl = { _, _ -> error("offline") })
            t.emit(taskState("t9", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals("Orchestra: the plan for \"t9\" is ready", t.shown.first().message)
        }

        @Test
        fun `looks a title up once per task`() {
            val t = Harness()
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            t.emit(taskState("t1", "integrating", "awaiting_user_review"))
            t.flush()
            assertEquals(2, t.shown.size)
            assertEquals(1, t.rpc("task.get").size)
        }
    }

    @Nested
    inner class ReviewAndFailures {
        @Test
        fun `review ready offers only Open Board on the diff view`() {
            val t = Harness()
            t.pick = { "Open Board" }
            t.emit(taskState("t1", "integrating", "awaiting_user_review"))
            t.flush()
            assertEquals(listOf(Shown(Level.INFO, "Orchestra: \"Add login\" is ready for review", listOf("Open Board"))), t.shown)
            assertEquals(listOf("t1" to "diff"), t.reveals)
        }

        @ParameterizedTest
        @ValueSource(strings = ["failed", "blocked"])
        fun `a failed or blocked subtask warns with Open Board only`(to: String) {
            val t = Harness()
            t.pick = { "Open Board" }
            t.emit(subtaskState("t1", "s2", "in_progress", to))
            t.flush()
            assertEquals(listOf(Shown(Level.WARN, "Orchestra: subtask s2 $to", listOf("Open Board"))), t.shown)
            assertEquals(listOf("t1" to "board"), t.reveals)
        }

        @Test
        fun `ignores other state changes and unrelated events`() {
            val t = Harness()
            t.emit(taskState("t1", "planning", "running"))
            t.emit(taskState("t1", "running", "completed"))
            t.emit(subtaskState("t1", "s1", "ready", "in_progress"))
            t.emit(subtaskState("t1", "s1", "in_review", "approved"))
            t.emit(ev("run.started", "t1", obj()))
            t.flush()
            assertTrue(t.shown.isEmpty())
        }
    }

    @Nested
    inner class BudgetPause {
        @Test
        fun `warns with the amounts and offers only Open Board on the board view`() {
            val t = Harness()
            t.pick = { "Open Board" }
            t.emit(budgetPaused("t1", "usd", 5.88, 5))
            t.flush()
            assertEquals(listOf(Shown(Level.WARN, "Orchestra: \"Add login\" paused: budget exceeded (\$5.88 of \$5.00)", listOf("Open Board"))), t.shown)
            assertEquals(listOf("t1" to "board"), t.reveals)
            assertTrue(t.rpc("task.resume").isEmpty())
        }

        @Test
        fun `uses the metric units for token and duration budgets`() {
            val t = Harness()
            t.emit(budgetPaused("t1", "tokens", 12000, 10000))
            t.emit(budgetPaused("t2", "duration", 620, 600))
            t.emit(budgetPaused("t3", "usd", 0.02, 0.015))
            t.flush()
            assertEquals(
                listOf(
                    "Orchestra: \"Add login\" paused: budget exceeded (12000 tokens of 10000 tokens)",
                    "Orchestra: \"Add login\" paused: budget exceeded (620 s of 600 s)",
                    "Orchestra: \"Add login\" paused: budget exceeded (\$0.02 of \$0.015)",
                ),
                t.shown.map { it.message },
            )
        }

        @Test
        fun `says nothing for a user pause`() {
            val t = Harness()
            t.emit(ev("task.state_changed", "t1", obj("from" to "running", "to" to "paused", "pausedFrom" to "running", "reason" to "user pause")))
            t.flush()
            assertTrue(t.shown.isEmpty())
        }

        @Test
        fun `notifies once per pause, and again after the task resumed and paused again`() {
            val t = Harness()
            t.emit(budgetPaused("t1", "usd", 5.88, 5))
            t.emit(budgetPaused("t1", "usd", 5.88, 5))
            t.flush()
            assertEquals(1, t.shown.size)
            t.emit(taskState("t1", "paused", "running"))
            t.emit(budgetPaused("t1", "usd", 11.2, 11))
            t.flush()
            assertEquals(
                listOf(
                    "Orchestra: \"Add login\" paused: budget exceeded (\$5.88 of \$5.00)",
                    "Orchestra: \"Add login\" paused: budget exceeded (\$11.20 of \$11.00)",
                ),
                t.shown.map { it.message },
            )
        }

        @Test
        fun `follows the focus-board suppression and the setting`() {
            val onBoard = Harness(boardVisible = true)
            onBoard.focused = true
            onBoard.emit(budgetPaused("t1", "usd", 5.88, 5))
            onBoard.flush()
            assertTrue(onBoard.shown.isEmpty())

            val off = Harness()
            off.enabled = false
            off.emit(budgetPaused("t1", "usd", 5.88, 5))
            off.flush()
            assertTrue(off.shown.isEmpty())
        }
    }

    @Nested
    inner class SuppressionAndSetting {
        @Test
        fun `shows nothing when the window is focused and the board is visible`() {
            val t = Harness(boardVisible = true)
            t.focused = true
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.emit(subtaskState("t1", "s1", "in_progress", "failed"))
            t.flush()
            assertTrue(t.shown.isEmpty())
        }

        @Test
        fun `shows when focused but the board is hidden`() {
            val t = Harness(boardVisible = false)
            t.focused = true
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(1, t.shown.size)
        }

        @Test
        fun `shows when the board is visible but the window is not focused`() {
            val t = Harness(boardVisible = true)
            t.focused = false
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(1, t.shown.size)
        }

        @Test
        fun `shows nothing when notifications are off`() {
            val t = Harness()
            t.enabled = false
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.emit(taskState("t1", "integrating", "awaiting_user_review"))
            t.emit(subtaskState("t1", "s1", "in_progress", "failed"))
            t.flush()
            assertTrue(t.shown.isEmpty())
            assertTrue(t.calls.isEmpty())
        }

        @Test
        fun `defaults to on when the setting is unset`() {
            assertTrue(OrchestraSettings.SettingsState().notifications)
            val t = Harness()
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertEquals(1, t.shown.size)
        }
    }

    @Nested
    inner class DedupeAndLifecycle {
        @Test
        fun `notifies once per requestId`() {
            val t = Harness()
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.emit(permissionRequested("p2", obj("command" to "ls")))
            t.flush()
            assertEquals(2, t.shown.size)
        }

        @Test
        fun `notifies once per task and state until the task leaves that state`() {
            val t = Harness()
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(1, t.shown.size)
            t.emit(taskState("t1", "awaiting_plan_approval", "planning"))
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.flush()
            assertEquals(2, t.shown.size)
        }

        @Test
        fun `notifies once per subtask and state`() {
            val t = Harness()
            t.emit(subtaskState("t1", "s1", "in_progress", "failed"))
            t.emit(subtaskState("t1", "s1", "in_progress", "failed"))
            t.emit(subtaskState("t1", "s2", "in_progress", "failed"))
            t.flush()
            assertEquals(listOf("Orchestra: subtask s1 failed", "Orchestra: subtask s2 failed"), t.shown.map { it.message })
        }

        @Test
        fun `a throwing UI call never escapes the event listener, and later events are still handled`() {
            val t = Harness()
            t.ui = { error("ui exploded") }
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            t.ui = null
            t.emit(permissionRequested("p2", obj("command" to "pwd")))
            t.flush()
            assertEquals(listOf("Orchestra: Bash wants to run `pwd`"), t.shown.map { it.message })
        }

        @Test
        fun `dispose stops handling events`() {
            val t = Harness()
            t.rules.dispose()
            t.emit(permissionRequested("p1", obj("command" to "ls")))
            t.flush()
            assertTrue(t.shown.isEmpty())
        }
    }

    @Nested
    inner class ReplaysAndAgentText {
        @Test
        fun `a replay of old events produces no toasts`() {
            val t = Harness()
            val before = System.currentTimeMillis() - 60_000
            t.emit(withTs(permissionRequested("old-p"), before))
            t.emit(withTs(taskState("t1", "planning", "awaiting_plan_approval"), before))
            t.emit(withTs(subtaskState("t1", "s1", "in_progress", "failed"), before))
            t.flush()
            assertTrue(t.shown.isEmpty())
        }

        @Test
        fun `drops an event whose seq it has already seen (a live event delivered again)`() {
            val t = Harness()
            val failed = subtaskState("t1", "s1", "in_progress", "failed")
            t.emit(failed)
            t.flush()
            t.emit(subtaskState("t1", "s1", "failed", "in_progress"))
            t.emit(failed)
            t.flush()
            assertEquals(listOf("Orchestra: subtask s1 failed"), t.shown.map { it.message })
        }

        @Test
        fun `describes a permission by rawInput command or locations path, as the board and the core do`() {
            val t = Harness()
            t.emit(permissionRequested("p1", obj("rawInput" to obj("command" to "npm test"))))
            t.emit(permissionRequested("p2", obj("locations" to buildJsonArray { add(obj("path" to "C:/repo/src/a.ts")) }), "Edit"))
            t.emit(permissionRequested("p3", obj("title" to "whatever"), "Fetch"))
            t.flush()
            assertEquals(
                listOf(
                    "Orchestra: Bash wants to run `npm test`",
                    "Orchestra: Edit wants to run `C:/repo/src/a.ts`",
                    "Orchestra: Fetch wants to run `Fetch`",
                ),
                t.shown.map { it.message },
            )
        }

        @Test
        fun `neutralises markdown links and caps every agent-controlled string at 200 characters`() {
            val t = Harness(title = "Fix [click](https://evil.example)")
            t.emit(permissionRequested("p1", obj("command" to "curl [x](https://evil.example) ${"a".repeat(300)}"), "[Bash](x)"))
            t.emit(taskState("t1", "planning", "awaiting_plan_approval"))
            t.emit(subtaskState("t1", "[s1](https://evil.example)", "in_progress", "failed"))
            t.flush()
            val messages = t.shown.map { it.message }
            for (m in messages) assertFalse(m.contains('['), m)
            assertTrue(Regex("^Orchestra: \\(Bash\\)\\(x\\) wants to run `curl \\(x\\)\\(https://evil\\.example\\) a+…`$").matches(messages[0]), messages[0])
            val command = messages[0].substring(messages[0].indexOf('`') + 1, messages[0].length - 1)
            assertEquals(200, command.length)
            assertTrue("Orchestra: the plan for \"Fix (click)(https://evil.example)\" is ready" in messages)
            assertTrue("Orchestra: subtask (s1)(https://evil.example) failed" in messages)
            assertEquals(3, messages.size)
        }
    }

    @Test
    fun `shown neutralises links and caps at 200`() {
        assertEquals("(a)(b)", shown("[a](b)"))
        assertEquals(200, shown("x".repeat(500)).length)
        assertTrue(shown("x".repeat(500)).endsWith("…"))
        assertEquals("ok", JsonPrimitive("ok").jsonPrimitive.content)
    }
}
