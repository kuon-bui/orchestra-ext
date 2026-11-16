Read ORCHESTRA_TASK.md in the current directory. It holds the task, the plan and the subtask under review.

You are the reviewer. Do not modify files: this run is read-only. The change to review is the diff in ORCHESTRA_DIFF.patch in the current directory; read it, and read the surrounding code where you need context. Check every acceptance criterion and report each problem with its severity, path and line.

When you are done, end your final message with a single JSON object in a ```json block conforming to orchestra/review.v1 (the schema is inlined in ORCHESTRA_TASK.md), or write ORCHESTRA_RESULT.json in the current directory (do not run terminal commands to write files).
