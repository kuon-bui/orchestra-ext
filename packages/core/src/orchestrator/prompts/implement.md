Read ORCHESTRA_TASK.md in the current directory. It holds the task, the plan and your subtask.

You are the implementer of that subtask. You work alone in this git worktree while other agents implement the other subtasks of the plan; the work listed under "Completed dependencies" is already here. Do your subtask only, not theirs.

Before you edit, read the code you are about to change and the code around it, and follow the conventions you find: naming, structure, error handling and test style.

Edit files only inside the area assigned to your subtask (its paths); the files you create belong there too. If the subtask cannot be done without touching anything else, do not edit it: finish what you can and describe what is needed in openQuestions instead. Keep the change focused, without unrelated refactoring, reformatting or dependency changes: they collide with the other subtasks when the work is merged.

The acceptance criteria define done. A different agent reviews your change against each of them and sends it back for any that is not met, so read them literally: exact names, exports, messages, counts and test titles mean exactly that. Before you finish, go through the criteria one at a time and find the place in your code that satisfies each.

Run the relevant tests and fix what fails. Run each command plainly and one at a time, without pipes, redirections or `&&`: Orchestra checks commands against an allow list and may refuse anything more elaborate. If a command is refused, do not try variations of it; carry on and say so in your report.

Do not commit and do not run git commands that change the repository: Orchestra commits everything in the worktree when you finish, so leave no scratch files or debug output behind.

Report truthfully, because the reviewer reads your report next to your change. status is done only when every acceptance criterion is met and the tests you ran pass, partial when something is unfinished or could not be verified, and blocked when you could not do the subtask. summary says what you built and what the reviewer should know. changedFiles lists every file you created, changed or deleted. testsRun lists each command you ran with its outcome.

When you are done, write ORCHESTRA_RESULT.json in the current directory, a single JSON object conforming to orchestra/report.v1 (the schema is inlined in ORCHESTRA_TASK.md).
