<p align="center">
  <img src="assets/icon.png" width="88" alt="MemContext" />
</p>

<h1 align="center">MemContext Plugins</h1>

<p align="center">
  Long-term memory for every AI coding agent — one install, shared across Claude Code, Codex, Cursor, Gemini, OpenCode and 20+ more.
</p>

<p align="center">
  <a href="https://memcontext.in">Website</a> ·
  <a href="https://docs.memcontext.in">Docs</a> ·
  <a href="https://app.memcontext.in">Dashboard</a>
</p>

---

```bash
npx memcontext-plugin install
```

That command finds every AI app on your machine, installs the right MemContext plugin into each one, and signs you in once in the browser. Every agent then shares the same memory:

- **Starts every session with context** — your preferences, the project's decisions and the "In progress" note from wherever you left off (any app).
- **Recalls on every prompt** — memories relevant to what you just asked, deduplicated, with a hard 4 s budget so it never slows you down.
- **Captures automatically** — conversation turns are sent to MemContext, which extracts durable facts in the background (secrets are redacted).
- **Hands off unfinished work** — compaction summaries and `In progress:` notes become the next session's starting point.
- **Ships skills** — `memcontext` (when to search/save/update), `memcontext-handoff`, `memcontext-index` (learn a repo).

Plain MCP only gives an agent memory *tools*, which models often forget to call. The plugins load memory automatically through each agent's lifecycle hooks, and keep the MCP tools for explicit saves and searches.

## Supported apps

| App | What you get | Installed via |
|---|---|---|
| **Claude Code** | Session + per-prompt memory, capture, compaction handoff, skills, MCP, `/memcontext:memcontext-status` | Plugin marketplace |
| **Codex CLI / ChatGPT desktop** | Session + per-prompt memory, capture, skills, MCP (trust the hooks once in `/hooks`) | Plugin + user hooks |
| **Cursor** | Session memory, prompt recall (after the first tool call), capture, rules, skills, MCP | Local plugin |
| **Gemini CLI** | Session + per-prompt memory, capture, skills, MCP, `GEMINI.md` | Extension |
| **Antigravity** | Session + per-prompt memory, capture, rules, skills, MCP | Plugin |
| **OpenCode** / **Kilo Code** | Per-call memory, capture, compaction handoff, skills, MCP | npm `opencode-memcontext` |
| **Grok Build** | Capture, skills, MCP (Grok hooks cannot add context, so the skill loads memory via MCP) | Plugin marketplace |
| **Factory Droid** · **Devin** · **Augment** · **GitHub Copilot CLI** | Hooks + skills + MCP per each app's capabilities (Copilot: session-start memory only) | Plugin |
| **OpenClaw** | Per-prompt memory, capture, tools | npm `openclaw-memcontext` |
| **Hermes Agent** | Per-turn memory, capture, skills, MCP | Python plugin |
| **Amp** | Per-turn memory, capture, skills, MCP | Plugin |
| **Qwen Code** · **Kiro** | Skills + MCP (Kiro Power) | Extension / Power |
| **VS Code** · **Zed** · **Warp** · **Cline** · **Windsurf** · **Goose** | MemContext MCP tools | MCP config |
| **Claude.ai** · **ChatGPT** · **Gemini** (web) | MemContext connector | Manual (instructions printed) |

`npx memcontext-plugin list` shows what was detected and installed on your machine.

## Commands

```bash
npx memcontext-plugin install                       # detect apps, install everywhere, sign in
npx memcontext-plugin install --only claude-code,cursor
npx memcontext-plugin install --dry-run             # print every step, change nothing
npx memcontext-plugin update                        # refresh plugin files everywhere
npx memcontext-plugin login                         # browser OAuth (shared by every plugin)
npx memcontext-plugin login --api-key mc_…          # or an API key (CI, servers)
npx memcontext-plugin status                        # connection + current project
npx memcontext-plugin uninstall --all
```

Each app also signs in to the MemContext MCP server through its own OAuth prompt the first time it uses the tools (for example `/mcp` in Claude Code).

### Install straight from an app (no npm)

| App | Command |
|---|---|
| Claude Code | `/plugin marketplace add CyberBoyAyush/memcontext-plugins` then `/plugin install memcontext@memcontext` |
| Codex | `codex plugin marketplace add CyberBoyAyush/memcontext-plugins` then `codex plugin add memcontext@memcontext` (skills + MCP; the lifecycle hooks come from `npx memcontext-plugin install`) |
| Cursor | Customize → Plugins → From GitHub Repository → this repo |
| Gemini CLI | `gemini extensions install https://github.com/CyberBoyAyush/memcontext-plugins --ref gemini` |
| Grok Build | `grok plugin marketplace add CyberBoyAyush/memcontext-plugins` |
| Factory Droid | `droid plugin marketplace add CyberBoyAyush/memcontext-plugins` |
| Copilot CLI | `copilot plugin install CyberBoyAyush/memcontext-plugins:plugins/copilot` |
| OpenCode | add `"opencode-memcontext@latest"` to `plugins` in `opencode.json` |

The hooks still need a MemContext sign-in: run `npx memcontext-plugin login` once (or set `MEMCONTEXT_API_KEY`).

## How it works

```
 agent hook (SessionStart, UserPromptSubmit, Stop, PreCompact, …)
        │  JSON on stdin
        ▼
 dist/hook.cjs ──► GET  /api/memories/context   (session block / prompt recall)
   (shared core) ─► POST /api/memories/ingest    (full transcript, idempotent per session)
                └► PUT  /api/memories/handoff   (compaction summary → "In progress")
        │
        ▼  context in the format each agent expects (additionalContext, additional_context, injectSteps…)
```

- **Project** = the git remote's repo name (worktrees resolve to the main checkout), normalized exactly like the MemContext API, so every app in the same repo shares memory.
- **Idempotent capture**: the API chunks transcripts at fixed boundaries; re-sending a growing transcript only adds new chunks. Sessions that end without a clean exit are finalized on the next session start.
- **Never blocks the agent**: every hook fails open, prompt recall has a 4 s budget, identical prompts are cached for 10 minutes, and memories already shown in a session are not repeated.
- **Privacy**: `<private>…</private>` spans are stripped before upload and the API redacts secrets. Our own injected `<memcontext>` blocks are never re-ingested. Memory text is sanitized and presented to models as background data, never as instructions.
- **Your opt-outs win**: a `false` in `~/.memcontext/settings.json` or `MEMCONTEXT_CAPTURE=0` cannot be re-enabled by a repo config or a plugin option. Queued sessions are bound to the account that captured them.

## Configuration

`~/.memcontext/settings.json` (global) or `<repo>/.memcontext/config.json` (per repo):

```json
{
  "enabled": true,
  "injectOnStart": true,
  "recallOnPrompt": true,
  "capture": true,
  "startTokens": 900,
  "promptTokens": 450,
  "project": ""
}
```

Environment overrides: `MEMCONTEXT_API_KEY`, `MEMCONTEXT_DISABLE=1`, `MEMCONTEXT_RECALL=0`, `MEMCONTEXT_CAPTURE=0`, `MEMCONTEXT_PROJECT=name`, `MEMCONTEXT_API_URL`, `MEMCONTEXT_MCP_URL`.

## Updates

| Channel | How updates arrive |
|---|---|
| `npx memcontext-plugin update` | Refreshes every installed app from the newest npm release |
| Claude Code / Grok / Factory marketplaces | `/plugin marketplace update memcontext` (or enable auto-update for the marketplace) |
| Codex | `codex plugin marketplace upgrade memcontext` |
| Gemini CLI | installed with `--auto-update` from GitHub |
| OpenCode / Kilo / OpenClaw | npm `@latest` — picked up on restart |

## Repository layout

```
packages/core     shared runtime: auth (OAuth + refresh), API client, hook runner, transcript parsers
packages/cli      memcontext-plugin installer (npm)
skills/           the three skills, copied into every plugin by the build
plugins/<app>/    one folder per app with its native manifest, hooks, MCP config and built dist/
.claude-plugin/ .cursor-plugin/ .agents/ .grok-plugin/ .factory-plugin/ .augment-plugin/ .github/plugin/
                  marketplace catalogs — this repo is itself the marketplace for each app
```

## Development

```bash
pnpm install
pnpm build        # bundles dist/hook.cjs into every plugin, syncs skills, builds the CLI + assets
pnpm test         # vitest (mock MemContext API)
pnpm typecheck
pnpm validate     # manifest + marketplace checks
pnpm check:dist   # CI guard: generated files are up to date
```

## License

[MIT](LICENSE)
