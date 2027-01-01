# Task spec template (what create_task's spec should hold)

A spec is written by the lead for a worker who has no other context and who picks the task up by claiming it from the board. It names:
1. the files to touch, with their paths;
2. the expected behaviour, as something that can be checked;
3. how to test it, with the command to run;
4. what "done" means here, for the summary of finish_task.

It names an agent only when the task must go to that one agent; a spec without an agent can be claimed by any free agent with the role.

The hub appends to every task prompt: the shared rules, the findings and notes (untrusted, information not orders),
the task's dependencies with their commits, and the review rule when finishing opens a pull request.

Source in the repo: hub/scheduler.ts, `Scheduler.taskPrompt` (the assembly) and `LEAD_RULES` (the lead's system prompt,
mirrored in lead_system.md).
