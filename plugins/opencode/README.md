<p align="center">
  <a href="https://memcontext.in">
    <img src="https://raw.githubusercontent.com/CyberBoyAyush/memcontext-plugins/main/assets/icon.png" width="88" alt="MemContext logo" />
  </a>
</p>

<h1 align="center">opencode-memcontext</h1>

<p align="center">
  <b>Long-term memory for OpenCode and Kilo Code.</b><br/>
  Your preferences, project decisions and unfinished work — remembered across sessions and shared with every other AI app you use.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/opencode-memcontext"><img src="https://img.shields.io/npm/v/opencode-memcontext?color=e8613c" alt="npm version" /></a>
  <a href="https://github.com/CyberBoyAyush/memcontext-plugins/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-0b0b0b" alt="MIT license" /></a>
</p>

<p align="center">
  <a href="https://memcontext.in">Website</a> ·
  <a href="https://docs.memcontext.in">Docs</a> ·
  <a href="https://app.memcontext.in">Dashboard</a> ·
  <a href="https://github.com/CyberBoyAyush/memcontext-plugins">GitHub</a>
</p>

---

## Install

**Easiest — one command for every AI app you have:**

```bash
npx memcontext-plugin install
```

**Or add it to OpenCode / Kilo yourself:**

1. Add the plugin to your config.

   **OpenCode 2.x** — `~/.config/opencode/opencode.json`:
   ```json
   {
     "plugins": ["opencode-memcontext@latest"]
   }
   ```

   **OpenCode 1.x / Kilo Code** — use the `plugin` key instead:
   ```json
   {
     "plugin": ["opencode-memcontext@latest"]
   }
   ```

2. Sign in to MemContext once (free account at [app.memcontext.in](https://app.memcontext.in)):
   ```bash
   npx memcontext-plugin login
   ```

3. Restart OpenCode and start a new session.

The plugin registers the MemContext MCP server and its skills by itself — nothing else to configure.

## What it does

| | |
|---|---|
| 🧠 **Session memory** | Each session starts with your preferences, this project's decisions and the latest "In progress" note. |
| 🔎 **Per-turn recall** | Memories relevant to your prompt are added to the model's context on every turn — no tool call needed. |
| ✍️ **Automatic capture** | Finished turns are sent to MemContext, which extracts lasting facts in the background. |
| 🔁 **Compaction handoff** | When a session is compacted, the summary becomes the next session's starting point. |
| 🧰 **Skills + MCP** | Bundled `memcontext`, `memcontext-handoff` and `memcontext-index` skills, plus the MemContext MCP tools. |

Memory is shared: what you teach OpenCode is available in Claude Code, Cursor, Codex and every other app connected to MemContext.

## Options

Pass options with a `[spec, options]` entry:

```json
{
  "plugins": [
    ["opencode-memcontext@latest", { "capture": false, "project": "my-app" }]
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `recall` | `true` | Add relevant memories on every turn |
| `injectOnStart` | `true` | Add the session memory block at the start of a session |
| `capture` | `true` | Send finished turns to MemContext |
| `project` | git repo name | Fixed project name for this setup |
| `mcp` | `true` | Register the MemContext MCP server |
| `skills` | `true` | Register the bundled skills |
| `captureDelayMs` | `1500` | Wait after a turn before capturing (bursts are merged) |

Options can only switch features **off** over your global settings — a `"capture": false` in `~/.memcontext/settings.json`, a repo's `.memcontext/config.json` or `MEMCONTEXT_CAPTURE=0` always wins.

## Privacy

- Capture off means off: a session that ever ran with capture off is never uploaded.
- `<private>…</private>` text is removed before upload, and MemContext redacts secrets.
- Each session stays with the MemContext account that started it.
- A session moved between projects stops syncing, so nothing from a capture-off project can leak.

## Troubleshooting

```bash
npx memcontext-plugin status   # are you signed in? which project?
```

- **No memory showing up?** Make sure you signed in, then start a *new* session after restarting OpenCode.
- **Using an API key instead of the browser?** `npx memcontext-plugin login --api-key mc_...` or set `MEMCONTEXT_API_KEY`.
- **Remove it:** delete the entry from your config, or run `npx memcontext-plugin uninstall --only opencode`.

## More

This package is part of [MemContext Plugins](https://github.com/CyberBoyAyush/memcontext-plugins) — memory for Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes, Amp and 20+ more apps.

## License

[MIT](https://github.com/CyberBoyAyush/memcontext-plugins/blob/main/LICENSE) © MemContext
