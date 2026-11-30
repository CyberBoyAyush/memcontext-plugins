# Implementation notes

How the MemContext plugins are built, why each decision was made, and how to extend them.

## Goals

1. One install (`npx memcontext-plugin install`) that wires MemContext into every AI agent on a machine.
2. Memory that arrives **automatically** (lifecycle hooks), not only when a model decides to call an MCP tool.
3. One shared runtime instead of one copy per agent (Supermemory ships 7 drifting copies of the same auth code).
4. Never slow down or break the host agent.

## Architecture

```
packages/core   TypeScript runtime, bundled into every plugin (never published alone)
  config.ts     API/MCP URLs, ~/.memcontext paths, settings (global + per-repo + env)
  auth.ts       credentials: env key > saved key > OAuth 2.1 (DCR + PKCE loopback, refresh with lock)
  api.ts        REST client: /context, /ingest, /handoff, /search, /memories (X-MemContext-Client header)
  project.ts    git remote -> project name, normalized exactly like the API (lowercase alnum)
  transcript.ts parsers for Claude Code, Codex rollouts, Gemini chats, Cursor/Factory/Copilot JSONL
  session.ts    per-session state: shown memory ids, sent count, deferred context, local transcript log
  harness.ts    harness profiles (output format, prompt/start injection support), event-name mapping
  render.ts     session guide, prompt-recall block (only unseen memories)
  hook.ts       the hook state machine (session-start, prompt, post-tool, stop, pre/post-compact, session-end)
  runtime.ts    the same behaviour for in-process plugins (OpenCode, OpenClaw, Amp)
  hook-entry.ts dist/hook.cjs entry: `node hook.cjs <harness> <event>`, JSON on stdin, always exit 0
packages/cli    memcontext-plugin: detect apps, install/uninstall/update, login, status, list
plugins/*       native packaging per app (manifests, hooks, MCP config, rules) + generated dist/skills
skills/         memcontext, memcontext-handoff, memcontext-index (source of truth, copied by the build)
scripts/        build.mjs (bundle + sync + --check), validate.mjs, mock-server.mjs
```

### Backend contract (unchanged MemContext API)

| Call | When | Notes |
|---|---|---|
| `GET /api/memories/context?project&maxTokens` | session start | server renders a budgeted `<memcontext>` block (handoff, preferences, recent) |
| `GET /api/memories/context?query&project&maxTokens` | each prompt | plugin re-renders only memories not shown yet this session |
| `POST /api/memories/ingest` | stop / pre-compact / session-end | **full** transcript each time; fixed chunk boundaries make re-sends no-ops; `final:false` holds back the trailing chunk |
| `PUT /api/memories/handoff` | post-compact | summary's `In progress:` line (or summary prefix) becomes the project handoff |

Transcripts are split into deterministic segments (≤ 800 messages and ≤ 1.5 MB, `<sessionId>#2`, …). Closed segments are sent once with `final:true` and tracked as acknowledged; a `deferred`/`limitExceeded` response is retried on the next hook instead of being counted as sent.

Session state lives in `~/.memcontext/sessions/*.json`, written under a per-session lock with merge semantics (shown ids union, progress max). Deferred context is set/taken atomically so parallel post-tool hooks cannot deliver it twice, and pending recall expires at the end of its turn.

### Hook behaviour

- **session-start**: fetch context and inject `context.text + <memcontext-guide>` (inner tags sanitized); then, within a 3 s budget, finalize up to two sessions idle for over an hour that never ended — only under the same account and only where capture is allowed. After `/clear` or compaction the shown-set resets.
- **prompt**: skip < 12 chars and `/ ! #`; 10-minute cache per identical prompt; 4 s budget; inject only unseen memories. Cursor and Augment cannot inject at prompt time, so recall is stored as pending for the next `post-tool` hook of the same turn (dropped if computed after the turn ended). Copilot (session start only) and Grok (passive hook stdout is ignored) skip prompt recall entirely.
- **stop**: read the harness transcript (append `last_assistant_message` if the file lags), ingest when the message count grew. Harnesses without a transcript (Grok, Devin) get a local log built from prompt/stop payloads.
- **pre-compact**: flush with `final:true`; on Claude Code print instructions so the summary ends with an `In progress:` line (Codex ignores PreCompact stdout).
- **post-compact**: save that line as the handoff.
- **session-end**: final flush.
- Errors are logged to `~/.memcontext/hook.log`; stdout stays empty. Not connected → one hint at session start.

### Output formats

| Harness | Format |
|---|---|
| Claude Code, Codex, Gemini CLI, Factory, Devin, Qwen, Augment | `{"hookSpecificOutput":{"hookEventName","additionalContext"}}` |
| Cursor | `{"additional_context"}` (sessionStart, postToolUse), `{"continue":true}` on beforeSubmitPrompt |
| Copilot | `{"additionalContext"}` |
| Antigravity | `{"injectSteps":[{"userMessage"}]}` |

## Per-app decisions (verified against official docs and the installed CLIs)

| App | Packaging | Notes from testing |
|---|---|---|
| Claude Code | `.claude-plugin/plugin.json`, `.mcp.json` (http + oauth scopes), `hooks/hooks.json`, skills, command | `claude plugin validate` passes; hooks verified live with `claude -p --plugin-dir` |
| Codex | Agent Plugins `plugin.json` + `mcp.json` + skills; **hooks in `$CODEX_HOME/hooks.json`** | Codex CLI 0.167 does not execute plugin-bundled hooks (`plugin_hooks` feature is `removed`), so the installer writes user-level hooks pointing to `~/.memcontext/bin/hook.cjs`. Users trust them once in `/hooks`. Hook-free plugin is also eligible for the public directory. |
| Cursor | `.cursor-plugin/plugin.json`, rules `.mdc`, Cursor-format hooks, `mcp.json` | prompt hook cannot inject → deferred to `postToolUse` |
| Gemini CLI | `gemini-extension.json` (`httpUrl` + oauth), `GEMINI.md`, `hooks/hooks.json` with `${extensionPath}` | install needs `--consent --skip-settings` and a "trust folder" answer; must sit at a repo root → `gemini` branch for git installs |
| Antigravity | `plugin.json`, `mcp_config.json` (`serverUrl`, eager core tools), `hooks.json` (cwd = plugin root), rule | `agy plugin validate --strict` passes; SessionStart hook verified firing |
| Grok Build | Claude layout, capture-only hooks | Grok ignores stdout from passive hooks, so memory arrives through the skill + MCP tools |
| Factory, Augment, Devin, Copilot | native manifests + Claude-style hooks with each app's root variable | not installed locally; built from docs |
| OpenCode / Kilo | npm `opencode-memcontext` (V2 `Plugin.define` + V1 hooks in one package) | registers the MCP server unless one with the same URL exists |
| OpenClaw | npm `openclaw-memcontext` 2.0.0 (upgrade of the existing 1.0.0) | `before_prompt_build`, `agent_end`, compaction hooks |
| Hermes | Python plugin (stdlib) | `pre_llm_call` context, background capture |
| Amp | single-file plugin `dist/index.js` | `agent.start` message, `agent.end` capture |
| Kiro, Qwen | Power / extension: skills + MCP | no hook API for context |
| VS Code, Zed, Warp, Cline, Windsurf, Goose | MCP config edits (JSONC/YAML, comment-preserving, backed up once) | |

## Privacy and account safety

- User opt-outs win: `false` in `~/.memcontext/settings.json` or `MEMCONTEXT_CAPTURE=0` cannot be re-enabled by a repo config or plugin option (same rule in the Python plugin).
- Each session is tagged with an account fingerprint (hash of API origin + credential identity). If the account changes mid-session the session is blocked from uploading; untagged or other-account sessions are never replayed by recovery.
- Saved credentials are bound to the API origin they were issued for and never sent elsewhere; credentialed requests refuse redirects; error messages and logs carry status codes, not response bodies.
- OAuth refresh is coordinated with a lock file shared by the Node and Python runtimes; a refresh that races a logout/login is discarded.
- Compaction summaries pass the same privacy filter as transcripts before becoming a handoff; memory text is sanitized so it cannot close or forge our context blocks.
- Durable ownership: the first account to claim a session id (`~/.memcontext/sessions/owners/`, exclusive create) owns it forever; uploads and recall run only as that owner.
- Sticky opt-outs: once any turn of a session runs where capture is off (or the workspace can't be verified), a `.denied` marker is written next to the owner record and nothing from that session is uploaded again (foreground, recovery, compaction handoffs). If the marker can't be written, the session state and owner record are deleted so it can never be claimed.
- Only sessions seen from a fresh start are captured: command hooks need a `startup`/`new`/`clear` session-start; native runtimes and Hermes refuse a session whose first snapshot holds more than one user turn they didn't watch being asked (matched by content), e.g. forks or sessions from before install. Such sessions still get memory, but are never uploaded.
- Shared chats (OpenClaw): a host-minted memory audience decides when present (`owner-private` yes, `conversation` no); otherwise group/channel/thread/per-peer DM session keys are shared and the main session is the operator's (senders OpenClaw admits there were approved by the operator; `dmScope: per-peer` isolates them). A turn that fails the check makes that session ineligible for upload for good; compaction and reset only act on sessions whose every turn passed. Tools act only as the conversation's MemContext owner (pinned per request). `/remember` `/recall` need the owner or a local authorized surface. Hermes messaging-gateway platforms get no hook recall or capture. Opt in with `allowSharedChats: true` (OpenClaw) or `MEMCONTEXT_ALLOW_SHARED_CHATS=1` (Hermes). Hermes exposes MCP servers to every platform, so the installer warns gateway users.
- Verified history: native runtimes record a `.seen` marker only after a fresh first capture; an owner record alone doesn't count. A session with a user turn under another MemContext account is denied for good. Compaction handoffs need a verified session. Command hooks require the live `observedFromStart` state for capture and recovery, and a state deleted by a failed opt-out is never written back (each state incarnation has a generation, persisted before any network wait).
- Native runtimes finalize a session after 10 quiet minutes (the server releases its trailing chunk; a later turn uploads again) and skip re-uploads by content signature, not message count. OpenCode V1/V2 keep ownership and consent records under a fixed `opencode` namespace even if the client label option changes. OpenCode V2's strict check also applies to a new session's first snapshot. OpenCode V2 never uploads a session that was ever moved between locations (a `location-switched` message in its history, or a `session.moved` event), and binds each prompt admission to the host's id for the message it creates (`messageID`), so prompts rewritten by other plugins still match and cancelled drafts vouch for nothing. Every completed compaction must be bound by id by this process (its own compaction hook, after the history it summarizes passed the check: the running row, or for a background precompute the row announced by `session.compaction.started`); compaction handoffs need a proven history. Prompt admissions persist per location but only count once `session.inbox.delivered` (whose `inboxID` is the prompt's `messageID`) is observed here with capture on; step replies are bound by `session.step.started.assistantMessageID`. Unproven messages pause uploads without a permanent deny. On unload, V2 saves unsent work as pending finals instead of uploading; the next runtime replays it under its current policy. The package is unreleased, so there are no older record namespaces to migrate. A Hermes session that ever runs on a messaging gateway is denied for good (it never uploads after moving back to the CLI); recall already shown in the CLI part of such a session may remain in its history.
- Exit safety: native runtimes save a pending final upload (`sessions/pending/`) before waiting on the network; the next process retries it under the same owner, opt-out and policy checks. Hermes drains captures and finals within one 5 s budget at exit. Recovery and Hermes re-check consent before every request.
- Amp without the thread API can't verify a new thread from the current turn alone, so such threads are not captured.
- Known limits: a fork whose copied history is a single user turn passes the fresh-start check; a native runtime restarted mid-session on a full disk at the exact first opt-out; per-request timers start after an OAuth refresh (≤3 s); OpenCode V1 keeps recall already shown in that conversation's history after an account switch (new recall stops). Storage-failure edge cases also remain: a writer stalled for over 4 s holding a state lock during a disk-full revocation; a signed-out first start racing a disk-full revocation; the owners directory turning read-only mid-session, then writable, then another account restarting the host. A rejected OpenCode draft that repeats a copied fork turn's exact text can use the one-unmatched-turn allowance. Hermes final uploads cut off at exit are not retried, and an abandoned Hermes request may still complete server-side (segments are idempotent). OpenCode V2: each new user turn must match a prompt this process admitted and each new assistant reply a model step that ran through its context hook (a step in a capture-off workspace denies the session).

## Installer

- Detects apps by CLI on `PATH` or config folder.
- `--source local` (default) copies the bundled marketplace to `~/.memcontext/marketplace` and installs from there (works offline, version-matched). `--source github[:owner/repo]` installs from the public repo so app marketplaces can auto-update.
- Marketplace apps use their own CLI (`claude plugin marketplace add` → `plugin install`); others get files copied or configs edited.
- Every edit is idempotent and written atomically; uninstall removes only our entries. An existing `memcontext` MCP entry that we did not write (different URL, headers or env) is kept, and plugin folders we create carry a `.memcontext-plugin` marker — folders without it are never replaced or deleted.
- One sign-in (`~/.memcontext/credentials.json`, mode 0600) is shared by every plugin; apps still run their own MCP OAuth for the tools.

## Testing

- `pnpm test`: core hook state machine against an in-process mock API, transcript parsers, runtime, every npm plugin, installer edits against a fake home.
- `python3 -m unittest discover plugins/hermes/tests`.
- `node scripts/validate.mjs [--external]`: manifests, marketplaces, hooks, skills (+ vendor validators).
- `scripts/mock-server.mjs`: run a local MemContext API for end-to-end runs without credentials.
- `test/eval/run-eval.mjs`: live A/B (no memory vs MCP only vs MCP + plugin) on Claude Code / Codex with your own key; `test/eval/cleanup.mjs` removes what it wrote.

## Live eval: plugin vs MCP only (2026-11-30)

`test/eval/run-eval.mjs` on a real account with existing memories. Built-in agent memory (CLAUDE.md, auto memory) disabled; each condition is a fresh process.

- **Recall**: 6 questions answerable only from memories saved earlier by other apps.
- **Handoff**: session 1 states facts and leaves work unfinished; session 2 is a new process that must recover them. Each condition uses its own repo and its own facts.

| Agent | Condition | Recall | Avg tool turns | Avg latency | Handoff |
|---|---|---|---|---|---|
| Claude Code (Sonnet) | no memory | 2/6* | 1.7 | 4.9 s | — |
| | MCP only | 4/6 | 2.7 | 6.6 s | fail |
| | **MCP + plugin** | **6/6** | **1.0** | 5.5 s | **pass** |
| Codex (gpt-6-astra) | no memory | 3/6* | 1.3 | 24.8 s | — |
| | MCP only | 2/6 | 1.8 | 20.1 s | fail |
| | **MCP + plugin** | **6/6**† | **1.0** | **11.9 s** | **pass** |

\* "No memory" passes are generic guesses that happen to match (e.g. "put it in Settings").
† Scored 5/6 by the original regex (`1,536` vs `1536`); the answer was correct, and the regex now accepts both.

Takeaways: with MCP only, the model must decide to search, and it often doesn't. When it does, it spends extra tool turns. Codex in `exec` mode also blocked some MCP calls. The plugin puts the right memory in context before the first token, so answers are correct in one turn and cross-session handoffs survive. Raw results are local only (`test/eval/results-*.json` is gitignored because answers quote personal memories).

## Releasing

1. Bump `packages/cli/package.json` version → `pnpm build` (syncs every manifest version and `VERSION`).
2. `pnpm ci`.
3. Publish npm: `memcontext-plugin` (packages/cli), `opencode-memcontext`, `openclaw-memcontext`.
4. Push the repo; refresh the `gemini` branch from `plugins/gemini` (manifest at root).
5. Optional directory submissions: Anthropic plugin directory, Cursor Marketplace, OpenAI plugin directory (hook-free build), xAI plugin-marketplace PR, ClawHub, Hermes catalog, Gemini gallery (repo topic `gemini-cli-extension`), official MCP registry (`server.json`).
