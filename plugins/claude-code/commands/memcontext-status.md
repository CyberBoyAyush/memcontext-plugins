---
description: Show MemContext connection status and what memory is loaded for this project
allowed-tools: Bash(node:*)
---

Run `node "${CLAUDE_PLUGIN_ROOT}/dist/hook.cjs" --status` and summarize the result for the user in 3–5 short lines: connected or not, account/auth source, current project name, and whether memory was found. If it says "not connected", tell the user to run `npx memcontext-plugin login` in a terminal (and `/mcp` → memcontext → Authenticate for the MemContext tools).
