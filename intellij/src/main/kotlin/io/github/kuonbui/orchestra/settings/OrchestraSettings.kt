package io.github.kuonbui.orchestra.settings

import com.intellij.openapi.components.BaseState
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.SimplePersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.components.service

/**
 * Machine-wide settings (application level only, never per project: a repository must not choose which binary runs
 * or with which environment, as in VS Code since P2.18).
 */
@Service(Service.Level.APP)
@State(name = "OrchestraSettings", storages = [Storage("orchestra.xml")])
class OrchestraSettings : SimplePersistentStateComponent<OrchestraSettings.SettingsState>(SettingsState()) {
    class SettingsState : BaseState() {
        var corePath by string("")
        var coreEnv by map<String, String>()
        var notifications by property(true)
    }

    /** Path of the core binary; empty means the downloaded one. */
    var corePath: String
        get() = state.corePath.orEmpty()
        set(value) {
            state.corePath = value.trim()
        }

    /** Extra environment for the core process. */
    var coreEnv: MutableMap<String, String>
        get() = state.coreEnv
        set(value) {
            state.coreEnv = value
        }

    var notifications: Boolean
        get() = state.notifications
        set(value) {
            state.notifications = value
        }

    companion object {
        fun getInstance(): OrchestraSettings = service()
    }
}
