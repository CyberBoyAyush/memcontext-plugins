---
name: memcontext-index
description: Learn the current repository and store its durable facts in MemContext (stack, commands, structure, conventions) so every AI app starts with project knowledge. Use when the user asks to index, learn, onboard or memorize this codebase or project.
when-to-use: index this repo, learn this codebase, memorize the project, onboard memcontext, remember this project
disable-model-invocation: true
---

# Index this project into MemContext

Goal: the facts a new teammate would need on day one, each confirmed in the repository. Quality over volume; only run when the user asked for it.

1. **Confirm the project name** (from the injected `<memcontext-guide>`, or the git remote's repo name, lowercase letters and digits only) and use it as `project` on every call.
2. **Check what is already known, per topic.** Call `search_memory` with full questions such as `"Which package manager and test runner does <project> use?"` and `"How is <project> deployed?"`, `project` set, `limit` 10. Skip facts that already exist; use `update_memory` on the exact `memoryId` for outdated ones.
3. **Read the essentials** (do not crawl everything): README, AGENTS.md / CLAUDE.md / GEMINI.md, package manifests (package.json, pyproject.toml, Cargo.toml, go.mod), workspace config, CI workflows, Dockerfile / deploy config, env examples (names only, never values), top-level folder layout.
4. **Save one atomic memory per fact** with `save_memory`, `project` set:
   - `fact`: language, framework, runtime versions, package manager, database/ORM, hosting/deploy target.
   - `fact`: how to install, run dev, test, lint, build (exact commands).
   - `context`: what the project is for and its main parts (one memory per major app/package with its path).
   - `decision`: architecture rules and conventions stated in docs (naming, folder rules, "all business logic in X").
   - `preference`: only explicit team/user preferences found in docs.
5. **Never save** secrets, env values, tokens, long code, or anything you inferred but could not confirm.
6. Finish with a short list of what you saved and anything notable you skipped.
