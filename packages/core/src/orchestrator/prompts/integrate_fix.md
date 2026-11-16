Read ORCHESTRA_TASK.md in the current directory. It holds the task and the plan whose subtasks were merged into this worktree.

You are fixing the integration: every subtask passed its own review, but the merged result fails verification. The failing command and the end of its output follow.

{{failingLog}}

Find the cause before you change anything: read the output, run the command yourself if you need more of it, and read the code it points at. The usual cause is two subtasks that each work alone but do not fit together: a name, signature, import or export that one of them changed, something defined twice, or a shared file both relied on.

Make the smallest change that makes the command pass by fixing that cause. You may edit any file this requires, but do not rewrite or revert the subtasks' work. Do not make the check pass by weakening it: do not delete, skip or loosen tests, and do not change the verification commands or their configuration. The one exception is a test that the merge itself left wrong; if you correct one, say so in your summary.

Run the failing command again to confirm that it passes. Orchestra then reruns every verification command listed in the plan, so do not break the others. Run each command plainly and one at a time, without pipes, redirections or `&&`: Orchestra checks commands against an allow list and may refuse anything more elaborate.

Do not commit and do not run git commands that change the repository: Orchestra commits everything in the worktree when you finish, so leave no scratch files or debug output behind.

Report truthfully. status is done only when you saw the failing command pass; otherwise partial or blocked, with what you found in summary. changedFiles lists every file you changed, and testsRun each command you ran with its outcome.

When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).
