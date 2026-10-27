Read ORCHESTRA_TASK.md in the current directory. It holds the task and the plan whose subtasks were merged into this worktree.

You are fixing the integration: the merged result fails verification. The failing command and its output follow.

{{failingLog}}

Make the smallest change that makes the command pass. You may edit any file this requires, but do not rewrite or revert the subtasks' work. Do not commit: Orchestra commits your changes.

When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).
