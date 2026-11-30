<p align="center">
  <a href="https://memcontext.in">
    <img src="https://raw.githubusercontent.com/CyberBoyAyush/memcontext-plugins/main/assets/icon.png" width="88" alt="MemContext logo" />
  </a>
</p>

<h1 align="center">openclaw-memcontext</h1>

<p align="center">
  <b>Long-term memory for OpenClaw.</b><br/>
  Your agent remembers your preferences, decisions and ongoing work — and shares that memory with every other AI app you use.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/openclaw-memcontext"><img src="https://img.shields.io/npm/v/openclaw-memcontext?color=e8613c" alt="npm version" /></a>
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

```bash
openclaw plugins install openclaw-memcontext
openclaw memcontext setup
```

`setup` signs you in to MemContext (free account at [app.memcontext.in](https://app.memcontext.in)) — in the browser, or paste an API key when it asks — then makes MemContext OpenClaw's memory plugin and grants the conversation hooks it needs. Restart to apply:

```bash
openclaw gateway restart
```

**Using several AI apps?** `npx memcontext-plugin install` sets up OpenClaw and every other app on your machine in one go — then run `openclaw memcontext setup` once to grant the hooks.

## What it does

| | |
|---|---|
| 🧠 **Session memory** | The first turn of a conversation starts with your preferences, project decisions and the latest "In progress" note. |
| 🔎 **Per-prompt recall** | Memories relevant to each message are added before the model answers. |
| ✍️ **Automatic capture** | Finished turns are sent to MemContext, which extracts lasting facts in the background. |
| 🔁 **Compaction + reset handoff** | Before a compaction or `/reset`, the conversation is saved and the summary becomes the next starting point. |
| 🧰 **Tools for the agent** | `memcontext_search` and `memcontext_store`. |
| 💬 **Commands for you** | `/remember <text>` and `/recall <query>` in chat. |

Memory is shared: what OpenClaw learns is available in Claude Code, Cursor, Codex and every other app connected to MemContext.

## CLI

```bash
openclaw memcontext setup            # sign in (browser or API key) + enable the plugin
openclaw memcontext status           # connection and current project
openclaw memcontext search "query"   # search your memories
```

## Configuration

Set options under the plugin's entry in `~/.openclaw/openclaw.json` (or in the OpenClaw UI):

| Option | Default | Description |
|---|---|---|
| `autoRecall` | `true` | Add memory on the first turn and relevant memories every turn |
| `autoCapture` | `true` | Send finished turns to MemContext |
| `allowSharedChats` | `false` | Also use your memory in group, channel and other people's chats |
| `projectStrategy` | `workspace` | `workspace` (git repo name), `config` (fixed `project`) or `none` |
| `project` | — | Project name when `projectStrategy` is `config` |
| `maxRecallResults` | `5` | Results for `memcontext_search` and `/recall` (1–10) |
| `flushOnReset` | `true` | Save the conversation before `/reset` |
| `flushOnCompaction` | `true` | Save before compaction and keep the summary as a handoff |
| `apiKey` | — | API key (supports `${ENV_VAR}`); otherwise your MemContext sign-in is used |
| `requestTimeoutMs` | `8000` | Request timeout (1000–30000) |

Plugin options can only switch features **off** over your global MemContext settings.

## Privacy

- **Your memory stays in your own conversations.** Group, channel, thread and other people's chats get no recall, no tools and no capture — unless you set `allowSharedChats: true`.
- **Owner-only commands.** `/remember` and `/recall` only work for the agent's owner.
- **Opt-outs stick.** A conversation that ever ran with capture off is never uploaded.
- `<private>…</private>` text is removed before upload, and MemContext redacts secrets.

If other people can DM your agent in its main session, set `session.dmScope: "per-peer"` in OpenClaw to keep their chats separate.

## Upgrading from 1.x

Version 2 is a rewrite on the shared MemContext runtime. Conversations that started before the upgrade aren't captured (their earlier turns were never checked) — start a new one with `/new`. Run `openclaw memcontext setup` again after upgrading.

## More

This package is part of [MemContext Plugins](https://github.com/CyberBoyAyush/memcontext-plugins) — memory for Claude Code, Codex, Cursor, Gemini CLI, OpenCode, Hermes, Amp and 20+ more apps.

## License

[MIT](https://github.com/CyberBoyAyush/memcontext-plugins/blob/main/LICENSE) © MemContext
