import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("org.jetbrains.kotlin.jvm") version "2.4.21"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "io.github.kuonbui"
version = providers.gradleProperty("pluginVersion").get()

kotlin {
    jvmToolchain(21)
    compilerOptions {
        // Code runs against the Kotlin stdlib the IDE bundles, which can be older than this compiler.
        apiVersion.set(KotlinVersion.KOTLIN_2_3)
        languageVersion.set(KotlinVersion.KOTLIN_2_3)
    }
}

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        intellijIdea(providers.gradleProperty("platformVersion"))
        testFramework(TestFrameworkType.Platform)
    }
    testImplementation(platform("org.junit:junit-bom:5.14.4"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    // Runs the IntelliJ test framework's JUnit 3 style tests (BasePlatformTestCase) on the JUnit Platform.
    testRuntimeOnly("org.junit.vintage:junit-vintage-engine")
    // The IntelliJ test framework still loads JUnit 4 classes.
    testImplementation("junit:junit:4.13.2")
}

// The plugin reads its own version from this resource (`pluginVersion()`), not from the platform's plugin manager,
// whose getPlugin is internal API in IntelliJ 2026.2.
tasks.processResources {
    val pluginVersion = providers.gradleProperty("pluginVersion")
    inputs.property("pluginVersion", pluginVersion)
    filesMatching("orchestra-plugin.properties") { expand("pluginVersion" to pluginVersion.get()) }
}

intellijPlatform {
    pluginConfiguration {
        version = providers.gradleProperty("pluginVersion")
        ideaVersion {
            sinceBuild = "261"
            untilBuild = provider { null }
        }
    }
    pluginVerification {
        ides {
            // The build platform (since-build 261), already downloaded to compile; `-PverifyIdes=<v1>,<v2>` checks
            // those IntelliJ IDEA versions instead.
            val only = providers.gradleProperty("verifyIdes").orNull?.split(',')?.map(String::trim)?.filter(String::isNotEmpty)
            if (only.isNullOrEmpty()) {
                create(IntelliJPlatformType.IntellijIdea, providers.gradleProperty("platformVersion"))
            } else {
                only.forEach { create(IntelliJPlatformType.IntellijIdea, it) }
            }
            // `-PverifyRecommended=true` adds the newest IDE releases and EAPs (4 IDEs on 2026-11-19, too big for a
            // CI runner's disk): run it by hand before claiming a newer IDE works.
            if (providers.gradleProperty("verifyRecommended").orNull == "true") recommended()
        }
    }
    buildSearchableOptions = false
    // No .form files or @NotNull instrumentation; the step needs javac in Gradle's own JVM, which may be a JRE.
    instrumentCode = false
}

// The board is the shared web-ui, built by `pnpm run build:web` (Gradle never runs pnpm): copied into the plugin's
// resources under /web-ui.
val webUiDist = rootDir.parentFile.resolve("packages/web-ui/dist")
val copyWebUi = tasks.register<Sync>("copyWebUi") {
    from(webUiDist)
    into(layout.buildDirectory.dir("generated/web-ui/web-ui"))
    val dist = webUiDist
    doFirst {
        if (!dist.resolve("index.html").isFile) {
            throw GradleException("packages/web-ui/dist is missing: run `pnpm run build:web` first")
        }
    }
}
// A release build passes `-PcoreChecksums=<file>` (scripts/core-checksums.mjs): the table is embedded as
// /orchestra/core-checksums.json and the plugin downloads the matching core. Without it this is a dev build that never
// downloads.
val coreChecksums = providers.gradleProperty("coreChecksums")
val copyCoreChecksums = tasks.register<Sync>("copyCoreChecksums") {
    into(layout.buildDirectory.dir("generated/core-checksums"))
    val table = coreChecksums.orNull?.let { file(it) }
    if (table != null) {
        from(table) {
            into("orchestra")
            rename { "core-checksums.json" }
        }
        doFirst {
            if (!table.isFile) throw GradleException("-PcoreChecksums: $table does not exist")
        }
    }
}
sourceSets.main {
    resources.srcDir(copyWebUi.map { it.destinationDir.parentFile })
    resources.srcDir(copyCoreChecksums.map { it.destinationDir })
}

tasks.test {
    useJUnitPlatform()
    // The integration test starts the core from source (`node packages/core/src/cli/main.ts`).
    systemProperty("orchestra.repoRoot", rootDir.parentFile.absolutePath)
    testLogging {
        events("passed", "skipped", "failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}

// Sandbox runs (manual checks, the G3 driver): trust projects, skip first-run consent dialogs, open the board.
val sandboxJvmArgs = listOf(
    "-Didea.trust.all.projects=true",
    "-Djb.consents.confirmation.enabled=false",
    "-Djb.privacy.policy.text=<!--999.999-->",
    "-Dide.show.tips.on.startup.default.value=false",
    // First-run tours open modal dialogs ("Meet the Islands Theme" for the UI 2026.1 switches to, the new users'
    // tour): while one is open the plugin's diff, scheduled for a non-modal state, waits behind it.
    "-Dide.experimental.ui.onboarding=false",
    "-Dide.newUsersOnboarding=false",
    "-Dorchestra.openBoardOnStartup=true",
    "-Dorchestra.devtools=true",
)

tasks.runIde {
    jvmArgs(sandboxJvmArgs)
    // `-PjcefDebugPort=9222` exposes the board's JCEF page over the Chrome DevTools Protocol.
    val debugPort = providers.gradleProperty("jcefDebugPort")
    jvmArgumentProviders.add(CommandLineArgumentProvider {
        debugPort.orNull?.let { listOf("-Dide.browser.jcef.debug.port=$it") } ?: emptyList()
    })
}

// The G3 driver (scripts/g3/intellij-launch.mjs): `runIdeForG3 -Pg3Sandbox=<dir> -Pg3Repo=<repo> -Pg3JcefPort=<port>`
// runs the same IDE with the plugin in a sandbox of its own (fresh config and idea.log for each run), opens the repo
// and exposes the board over CDP.
val g3Sandbox = providers.gradleProperty("g3Sandbox")
val g3Repo = providers.gradleProperty("g3Repo")
val g3JcefPort = providers.gradleProperty("g3JcefPort")
intellijPlatformTesting {
    runIde {
        register("runIdeForG3") {
            g3Sandbox.orNull?.let { sandboxDirectory = file(it) }
            task {
                jvmArgs(sandboxJvmArgs)
                jvmArgumentProviders.add(CommandLineArgumentProvider {
                    g3JcefPort.orNull?.let { listOf("-Dide.browser.jcef.debug.port=$it") } ?: emptyList()
                })
                argumentProviders.add(CommandLineArgumentProvider { listOfNotNull(g3Repo.orNull) })
            }
        }
    }
}
