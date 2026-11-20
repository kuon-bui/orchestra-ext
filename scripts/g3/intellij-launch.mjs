// Launches the IntelliJ IDEA sandbox for the G3 driver (spec 2026-11-18-p3-g3-design.md §5.7): `gradlew runIdeForG3`
// (intellij/build.gradle.kts) runs the IDE the plugin builds against, with the plugin under development, in a sandbox
// of its own: a fresh config whose orchestra.xml holds the core path and env, its own idea.log, the repo opened as the
// project, first-run dialogs off, and the board's JCEF page on a CDP port (`ide.browser.jcef.debug.port`).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const INTELLIJ_DIR = path.join(root, 'intellij');

/** The Gradle task, and so the suffix of the sandbox folders (`config_runIdeForG3`, `log_runIdeForG3`...). */
export const G3_RUN_TASK = 'runIdeForG3';

/** Folders of a G3 sandbox. */
export function sandboxPaths(sandboxDir) {
  const config = path.join(sandboxDir, `config_${G3_RUN_TASK}`);
  const logDir = path.join(sandboxDir, `log_${G3_RUN_TASK}`);
  return { config, options: path.join(config, 'options'), logDir, ideaLog: path.join(logDir, 'idea.log') };
}

const xmlAttr = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The plugin's application settings file (`OrchestraSettings`, storage orchestra.xml) with the core path and env.
 *
 * @param {{ corePath?: string; coreEnv?: Record<string, string> }} o
 */
export function orchestraSettingsXml(o) {
  const lines = ['<application>', '  <component name="OrchestraSettings">'];
  if (o.corePath) lines.push(`    <option name="corePath" value="${xmlAttr(o.corePath)}" />`);
  const env = Object.entries(o.coreEnv ?? {});
  if (env.length > 0) {
    lines.push('    <option name="coreEnv">', '      <map>');
    for (const [k, v] of env) lines.push(`        <entry key="${xmlAttr(k)}" value="${xmlAttr(v)}" />`);
    lines.push('      </map>', '    </option>');
  }
  lines.push('  </component>', '</application>', '');
  return lines.join('\n');
}

/**
 * Advanced Settings of a fresh sandbox (advancedSettings.xml). A newly opened project shows README.md in a Markdown
 * preview, which is a second JCEF page next to the board: Playwright attaches to every page of the CDP endpoint and
 * was seen never to list the board then. `ide.open.readme.md.on.startup` is an Advanced Setting, so a `-D` system
 * property does not change it.
 */
export function advancedSettingsXml() {
  return [
    '<application>',
    '  <component name="AdvancedSettings">',
    '    <option name="settings">',
    '      <map>',
    '        <entry key="ide.open.readme.md.on.startup" value="false" />',
    '      </map>',
    '    </option>',
    '  </component>',
    '</application>',
    '',
  ].join('\n');
}

/**
 * The product name the IDE logs at startup (`IDE: IntelliJ IDEA (build #IU-…)`), which is also the full product name
 * the plugin sends as its `clientName`. Null until the line is there.
 *
 * @param {string} ideaLogText
 */
export function ideProductName(ideaLogText) {
  const m = /- IDE: (.+?) \(build #/.exec(ideaLogText);
  return m ? m[1] : null;
}

/**
 * Starts the sandbox. Resolves once Gradle has started (not once the IDE is up: wait for the board with
 * `connectBoard`). Gradle's output goes to `<sandbox>/gradle.log`.
 *
 * @param {{ repo: string; sandboxDir: string; jcefPort: number; corePath?: string; coreEnv?: Record<string, string>;
 *   env?: NodeJS.ProcessEnv; log: (msg: string) => void }} o
 * @returns {Promise<{ proc: import('node:child_process').ChildProcess; ideaLog: string; gradleLog: string }>}
 */
export async function launchIntelliJ(o) {
  const paths = sandboxPaths(o.sandboxDir);
  mkdirSync(paths.options, { recursive: true });
  writeFileSync(path.join(paths.options, 'orchestra.xml'), orchestraSettingsXml(o));
  writeFileSync(path.join(paths.options, 'advancedSettings.xml'), advancedSettingsXml());
  const gradleLog = path.join(o.sandboxDir, 'gradle.log');
  const out = openSync(gradleLog, 'a');
  const args = [
    G3_RUN_TASK,
    `-Pg3Sandbox=${o.sandboxDir}`,
    `-Pg3Repo=${o.repo}`,
    `-Pg3JcefPort=${o.jcefPort}`,
    '--console=plain',
  ];
  // gradlew.bat is a batch file: run it through cmd /c (as scripts/package-intellij.mjs does), by absolute path.
  const gradlew = path.join(INTELLIJ_DIR, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const [command, commandArgs] =
    process.platform === 'win32' ? [process.env.ComSpec || 'cmd.exe', ['/c', gradlew, ...args]] : [gradlew, args];
  o.log(`Launching IntelliJ: gradlew ${args.join(' ')} (log ${gradleLog})`);
  const proc = spawn(command, commandArgs, {
    cwd: INTELLIJ_DIR,
    env: o.env ?? process.env,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    proc.once('spawn', resolve);
    proc.once('error', reject);
  });
  return { proc, ideaLog: paths.ideaLog, gradleLog };
}

/** Reads idea.log, or '' while it does not exist yet. */
export function readIdeaLog(ideaLog) {
  return existsSync(ideaLog) ? readFileSync(ideaLog, 'utf8') : '';
}

/**
 * Pids of processes whose command line contains every one of `needles` (the IDE's JVM carries
 * `-Didea.config.path=<sandbox>/config_runIdeForG3`).
 *
 * @param {string[]} needles
 * @returns {number[]}
 */
export function findProcesses(needles) {
  try {
    if (process.platform === 'win32') {
      const script =
        "$n = $env:G3_NEEDLES | ConvertFrom-Json; Get-CimInstance Win32_Process | Where-Object { $c = $_.CommandLine; $c -and @($n | Where-Object { -not $c.Contains($_) }).Count -eq 0 } | ForEach-Object { $_.ProcessId }";
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        env: { ...process.env, G3_NEEDLES: JSON.stringify(needles) },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out.split(/\s+/).filter(Boolean).map(Number).filter((pid) => pid !== process.pid);
    }
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    return out
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
      .filter((m) => m && needles.every((n) => m[2].includes(n)))
      .map((m) => Number(m[1]))
      .filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}

/**
 * What the sandbox IDE's JVM command line may contain: Gradle passes `-Didea.config.path=` with forward slashes
 * (`C:/Users/…/config_runIdeForG3`), so on Windows both spellings are tried.
 *
 * @param {string} sandboxDir
 * @returns {string[]}
 */
export function ideaConfigArgs(sandboxDir) {
  const config = sandboxPaths(sandboxDir).config;
  return [...new Set([config, config.replace(/\\/g, '/')])].map((p) => `-Didea.config.path=${p}`);
}

/** Pids of the sandbox IDE's JVM. */
export function intellijPids(sandboxDir) {
  return [...new Set(ideaConfigArgs(sandboxDir).flatMap((arg) => findProcesses([arg])))];
}

/**
 * Saves a PNG of the IDE's main window (Windows: `PrintWindow`, which also draws a window covered by another one).
 * Returns the file, or an error message when there is no window or the platform is not supported.
 *
 * @param {number[]} pids
 * @param {string} file
 * @returns {{ file: string } | { error: string }}
 */
export function captureWindow(pids, file) {
  if (process.platform !== 'win32') return { error: `window capture is not implemented on ${process.platform}` };
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class G3Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
}
'@
$h = [IntPtr]::Zero
foreach ($id in ($env:G3_PIDS -split ',')) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { $h = $p.MainWindowHandle; break }
}
if ($h -eq [IntPtr]::Zero) { Write-Error 'no IDE window'; exit 3 }
$r = New-Object G3Win+RECT
[void][G3Win]::GetWindowRect($h, [ref]$r)
$w = $r.R - $r.L; $ht = $r.B - $r.T
if ($w -le 0 -or $ht -le 0) { Write-Error 'empty window'; exit 4 }
$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [G3Win]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc); $g.Dispose()
$bmp.Save($env:G3_FILE, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
if (-not $ok) { Write-Error 'PrintWindow failed'; exit 5 }
`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, G3_PIDS: pids.join(','), G3_FILE: file },
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
    });
    return { file };
  } catch (err) {
    return { error: (err.stderr || err.message || String(err)).toString().trim().split('\n')[0] };
  }
}
