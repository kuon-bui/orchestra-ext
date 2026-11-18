# Orchestra

Orchestra lets several coding agents work on one task together, right in VS Code or Antigravity IDE. A planner agent
splits the task into subtasks, implementer agents work on them in parallel (each in its own git worktree), other
agents review the work, and Orchestra merges the result into an integration branch for you to review.

The extension ships the Orchestra core for your platform (Windows x64, Linux x64/arm64, macOS x64/arm64) and starts
it on its own. You do not install anything else to get the board.

## Requirements

- **Claude Code, signed in.** The built-in `claude` agent runs Claude Code. Sign in once, for example with the Claude
  Code extension for VS Code, or run `claude` and log in if you have the CLI.
- **The Claude Code binary.** Orchestra looks for it in this order:
  1. `CLAUDE_CODE_EXECUTABLE`, if you set it (in your environment or in `orchestra.coreEnv`);
  2. `claude` on your `PATH`;
  3. the newest copy inside an installed Claude Code extension (VS Code or Antigravity);
  4. a copy Orchestra downloaded before, in `~/.orchestra/adapters`.

  If none is found, Orchestra downloads the pinned Claude Code binary once (about 100 MB, checked against the
  lockfile hash) the first time a run needs it, or when you check the agent on the Agents screen. The Agents screen
  shows the progress. Health checks never start the download.
- **Optional: more agents.** Other ACP agents (for example a 9router agent) can be added in
  `~/.orchestra/config.json`. Orchestra uses the same config as its CLI.
- A git repository opened as the workspace folder.

## Open the board

- Click the **Orchestra** icon in the activity bar, or run **Orchestra: Open Board** from the Command Palette.
- Create a task, approve its plan (or let it run in auto mode), answer permission requests, and review the result
  and its diff.
- When Orchestra needs you while you are not looking at the board (a permission request, a plan to approve, a task to
  review, a failed subtask, a budget pause), you get a notification. You can approve a permission or a plan from the
  notification, or open the board on that task.
- The status bar shows the core connection and the number of running agents. If the core stops, the extension
  restarts it and reconnects.

## Pause, resume and budget

- A running task has a **Pause** button on its card. A paused task has **Resume**.
- When a task goes over its budget (cost, tokens or time), Orchestra pauses it and shows how much it used. Resume asks
  for a new limit, filled in with about one more budget's worth; it must be above what the task already used.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `orchestra.corePath` | `""` | Path to another Orchestra core executable. Empty uses the bundled core. |
| `orchestra.coreEnv` | `{}` | Extra environment variables for the core process, for example `{ "ORCHESTRA_HOME": "D:/orchestra-data" }`. |
| `orchestra.notifications` | `true` | Show native notifications when Orchestra needs you. |

`orchestra.corePath` and `orchestra.coreEnv` are **machine settings**: they are read from your user settings only.
A value in a repository's `.vscode/settings.json` is ignored, so a cloned repository cannot choose which program runs
or with which environment.

## More

- Source, issues and documentation: <https://github.com/kuon-bui/orchestra-ext>
- License: MIT (see `LICENSE`).
