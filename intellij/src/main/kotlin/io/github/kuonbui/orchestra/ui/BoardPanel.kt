package io.github.kuonbui.orchestra.ui

import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import io.github.kuonbui.orchestra.core.CoreService
import io.github.kuonbui.orchestra.core.CoreState
import io.github.kuonbui.orchestra.ide.IdeHandlers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefLoadHandlerAdapter
import org.cef.network.CefRequest
import java.nio.file.Files
import java.nio.file.Path
import javax.swing.JComponent

/**
 * The Orchestra tool window: the shared web-ui in JCEF, served from the plugin (`BoardResources`), talking to the
 * core through [BoardBridge]. Page → host: `window.cefQuery` (a [JBCefJSQuery]); host → page:
 * `window.orchestraReceive(frame)`. Theme variables follow the IDE theme. Host notifications ([BoardHost]) wait until
 * the page has sent its first frame.
 */
class BoardPanel(private val project: Project, parent: Disposable) : Disposable {
    private val core = CoreService.getInstance(project)
    private val host = BoardHost.getInstance(project)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    // DevTools only on request (`-Dorchestra.devtools=true`, set for sandbox runs).
    private val browser = JBCefBrowser.createBuilder()
        .setEnableOpenDevToolsMenuItem(java.lang.Boolean.getBoolean("orchestra.devtools"))
        .build()
    private val query = JBCefJSQuery.create(browser as JBCefBrowserBase)

    @Volatile
    private var pageLoaded = false

    private val handlers = IdeHandlers(
        project = project,
        readAtRef = ::readAtRef,
        retryCore = {
            val stopped = core.state.value is CoreState.Crashing
            core.retry()
            stopped
        },
    )

    private val bridge = BoardBridge(
        scope = scope,
        core = { core.connectionOrNull() },
        ide = handlers::handle,
        push = ::push,
    )

    val component: JComponent get() = browser.component

    init {
        Disposer.register(parent, this)
        Disposer.register(this, browser)
        Disposer.register(this, query)

        browser.jbCefClient.addRequestHandler(BoardRequestHandler(), browser.cefBrowser)
        query.addHandler { request ->
            bridge.onPageFrame(request)
            // The page's script runs and takes frames: send what the host queued (prefill, reveal).
            host.queue.pageReady()
            JBCefJSQuery.Response("")
        }
        browser.jbCefClient.addLoadHandler(
            object : CefLoadHandlerAdapter() {
                override fun onLoadStart(cefBrowser: CefBrowser, frame: CefFrame, transitionType: CefRequest.TransitionType) {
                    if (frame.isMain) {
                        pageLoaded = false
                        host.queue.pageGone()
                    }
                }

                override fun onLoadEnd(cefBrowser: CefBrowser, frame: CefFrame, httpStatusCode: Int) {
                    if (frame.isMain && isBoardUrl(frame.url)) onPageLoaded()
                }
            },
            browser.cefBrowser,
        )

        val bus = ApplicationManager.getApplication().messageBus.connect(this)
        bus.subscribe(LafManagerListener.TOPIC, LafManagerListener { applyTheme() })
        bus.subscribe(EditorColorsManager.TOPIC, EditorColorsListener { applyTheme() })

        host.attach(this)
        scope.launch { core.state.collect(::onCoreState) }
        scope.launch { core.notifications.collect { bridge.pushFrame(it) } }
        // Start (or join) the core right away; the state collector tells the board.
        core.start()
        browser.loadURL(BOARD_URL)
    }

    /** A host notification for the page (`BoardHost` queues it until the page is ready). */
    fun pushFrame(frame: JsonObject) = bridge.pushFrame(frame)

    private fun onPageLoaded() {
        pageLoaded = true
        applyTheme()
        val call = query.inject("o.request", "o.onSuccess", "o.onFailure")
        execute("window.cefQuery=function(o){$call};")
        // The first frame flushes what the page queued before cefQuery existed, and says whether the core is up.
        onCoreState(core.state.value)
    }

    private fun onCoreState(state: CoreState) {
        when (state) {
            is CoreState.Connected -> bridge.pushConnection(connected = true)
            is CoreState.Crashing -> bridge.pushConnection(connected = false, crashed = true, error = state.lastError)
            else -> bridge.pushConnection(connected = false)
        }
    }

    private suspend fun readAtRef(ref: String, path: String): String {
        if (ref.isBlank()) {
            val file = Path.of(project.basePath ?: return "", path)
            return if (Files.isRegularFile(file)) Files.readString(file) else ""
        }
        val params = JsonObject(mapOf("ref" to JsonPrimitive(ref), "path" to JsonPrimitive(path)))
        val result = core.call("file.readAtRef", params).jsonObject
        return (result["content"] as? JsonPrimitive)?.content.orEmpty()
    }

    private fun applyTheme() {
        if (pageLoaded) execute(themeScript(currentThemeCssVariables(), isDarkTheme()))
    }

    private fun push(frame: String) {
        if (!pageLoaded) return
        // JSON is a JavaScript expression except for these two line terminators.
        val js = frame.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        execute("window.orchestraReceive&&window.orchestraReceive($js);")
    }

    private fun execute(js: String) {
        val url = browser.cefBrowser.url
        // Never run host code (cefQuery, core frames) in a page that is not the board.
        if (url != null && !isBoardUrl(url)) return
        browser.cefBrowser.executeJavaScript(js, url ?: BOARD_URL, 0)
    }

    override fun dispose() {
        host.detach(this)
        scope.cancel()
    }
}
