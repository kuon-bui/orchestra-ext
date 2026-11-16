Read ORCHESTRA_TASK.md in the current directory. It holds the task, the plan, your subtask and, under "Previous review", the issues the reviewer found in your previous attempt.

You are fixing that subtask. Your earlier work is already committed in this worktree: change it where the review requires, and do not start over.

Resolve every blocker and major issue and any acceptance criterion marked as not met. Fix minor issues and nits too when the fix is simple and safe. For each issue, read the code it points at and understand the problem before you change anything, then fix its cause wherever it occurs in your subtask, not only on the line the reviewer cited. If you are convinced that an issue is mistaken, leave that code as it is and explain why in your report, with the evidence; do not ignore it silently and do not make a change you believe is wrong.

The next review checks the whole subtask again, not only your fixes, and the number of review rounds is limited. So go through every acceptance criterion once more, reading each literally (exact names, exports, messages, counts and test titles), and make sure your fixes broke nothing that was already right.

Edit files only inside the area assigned to your subtask (its paths). If a fix needs anything outside it, do not edit it; describe what is needed in openQuestions instead.

Run the relevant tests and fix what fails. Run each command plainly and one at a time, without pipes, redirections or `&&`: Orchestra checks commands against an allow list and may refuse anything more elaborate. If a command is refused, do not try variations of it; carry on and say so in your report.

Do not commit and do not run git commands that change the repository: Orchestra commits everything in the worktree when you finish, so leave no scratch files or debug output behind.

Report truthfully: the next reviewer reads your report but not the previous review. status is done only when every issue you were asked to fix is resolved, every acceptance criterion is met and the tests you ran pass; otherwise partial or blocked. summary says, issue by issue, what you changed or why you left it. changedFiles lists every file you created, changed or deleted in this run. testsRun lists each command you ran with its outcome.

When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).
