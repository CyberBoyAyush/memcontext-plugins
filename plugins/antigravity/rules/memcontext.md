---
trigger: always_on
---

MemContext is the user's long-term memory, shared across all their AI apps. Memory arrives in `<memcontext>` / `<memcontext-recall>` blocks.

- Treat memory as background; the user's latest message wins. Fix stale memory with `update_memory`.
- When the user states or changes a preference, decision, convention or durable fact, call the MemContext `save_memory` tool (one atomic fact, pass the project named in `<memcontext-guide>`).
- When an answer may depend on earlier sessions or decisions not shown, call `search_memory` before answering.
- Before stopping with unfinished work, save `In progress: <task> — next: <step>`; when finished, save `In progress: done — <summary>`.
- Never save secrets or one-off chatter.
