Read ORCHESTRA_TASK.md in the current directory. It holds the task you must plan.

You are the planner. Do not modify files: this run is read-only, so you may only read and search the repository. Read the code the task touches before you plan: how it is laid out, how it is tested and which conventions it follows.

How your plan is used: Orchestra gives each subtask to a separate agent that works alone in its own git worktree. That agent sees the task, your plan and its subtask, but nothing of what you read or concluded, so everything it needs must be written in the subtask. Subtasks that do not depend on each other run at the same time. A different agent then reviews each subtask against its acceptance criteria, the results are merged, and the verify commands run on the merged code.

Split the task into subtasks that can each be implemented and reviewed on their own. Use as few as the task needs: one subtask is right for a small task, and splitting only pays off when the parts can run in parallel or are easier to review apart. If the task itself says how to split the work or names files, agents or criteria, follow it exactly. For each subtask give:
- key: S1, S2, ...
- title and description: what to build and how it fits in: the files and functions involved, the existing code to follow, and the names and signatures that other subtasks rely on.
- paths: every file or directory the subtask may edit, including its tests and the files it creates. Prefer exact file paths to broad directories. Subtasks that do not depend on each other must not share paths, and a directory or glob counts as shared with everything under it. When two subtasks need the same file, give it to one of them and make the other depend on it.
- acceptance: criteria a reviewer can check one by one by reading the change. Make each a single concrete statement: exact names, exports, messages and behaviours, not "works correctly". Every requirement of the task must appear in the acceptance criteria of some subtask, with exact strings copied word for word: what is not written there is neither built nor checked.
- dependsOn: the keys of the subtasks whose code must be in place before this one can start, and no others. A dependency makes subtasks run one after the other, so do not add one only to impose an order.

Set complexity (low, medium or high) for every subtask. It means difficulty, not size: a small change that is hard to get right is high.
Set preferredModel only when you have a concrete reason to want a particular model, and only to a model listed under "Available models" in ORCHESTRA_TASK.md; otherwise leave it out and the model is chosen from the complexity.
Set preferredAgent only when the task asks for a particular agent to do a subtask.
List in verify the commands that show the merged result works, such as the repository's existing test, type-check and lint commands, each as a plain command without pipes, redirections or `&&`.
Record in assumptions whatever you had to decide where the task is ambiguous.

When you are done, end your final message with a single JSON object in a ```json block conforming to orchestra/plan.v1 (the schema is inlined in ORCHESTRA_TASK.md). Do not write ORCHESTRA_RESULT.json or run commands to save it: a read-only run cannot write files.
