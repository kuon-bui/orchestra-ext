Read ORCHESTRA_TASK.md in the current directory. It holds the task, the plan, your subtask and the issues the reviewer found in your previous attempt.

You are fixing that subtask. Resolve every blocker and major issue and any acceptance criterion marked as not met; edit files only inside the area assigned to your subtask (its paths). Run the relevant tests, and do not commit: Orchestra commits your changes.

When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).
