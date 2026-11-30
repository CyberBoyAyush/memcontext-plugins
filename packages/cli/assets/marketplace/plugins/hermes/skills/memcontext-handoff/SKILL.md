---
name: memcontext-handoff
description: Save a MemContext "In progress" handoff so the next session, in any AI app, can resume this work. Use when the user is wrapping up, pausing, switching tools, says "continue later", "save progress", "hand off", or when the conversation is about to end or be compacted with work unfinished.
when-to-use: wrap up, pause, stop for now, continue later, save progress, hand off, switch to another tool, end of day
---

# Hand off unfinished work

1. Summarize the current state in one memory, at most ~800 characters:
   `In progress: <goal> — done: <what is finished> — next: <the very next concrete step> — notes: <blockers, files, commands>`
2. Call the MemContext `save_memory` tool with that content, `category: "context"` and the current `project` (the injected `<memcontext-guide>` names it).
3. Name real files, commands and decisions so a different agent can resume without re-reading the conversation. Never include secrets.
4. If the work is actually complete, save `In progress: done — <what was completed>` instead, so nobody resumes finished work.
5. Confirm to the user in one short sentence what was saved.

Only one handoff exists per project; a new one replaces the old one automatically.
