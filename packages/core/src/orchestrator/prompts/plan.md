Read ORCHESTRA_TASK.md in the current directory. It holds the task you must plan.

You are the planner. Do not modify files: this run is read-only, so you may only read and search the repository to understand it.
Split the task into small subtasks that can be implemented and reviewed independently. For each subtask give a key (S1, S2, ...), the files or directories it may edit (paths), acceptance criteria, and the keys it depends on. Subtasks that do not depend on each other must not share paths.
Set complexity (low, medium or high) for every subtask. It means difficulty, not size: a small change that is hard to get right is high.
Set preferredModel only when you have a concrete reason to want a particular model, and only to a model listed under "Available models" in ORCHESTRA_TASK.md; otherwise leave it out and the model is chosen from the complexity.

When you are done, end your final message with a single JSON object in a ```json block conforming to orchestra/plan.v1 (the schema is inlined in ORCHESTRA_TASK.md), or write ORCHESTRA_RESULT.json in the current directory (do not run terminal commands to write files).
