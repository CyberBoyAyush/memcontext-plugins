import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { MockMemContextApi } from "../../../test/helpers/mock-api.js";
import { formatContext, normalizeInput, runHook } from "../src/hook.js";
import { normalizeEvent } from "../src/harness.js";
import { detectProject, normalizeProject, repoNameFromRemote } from "../src/project.js";

const api = new MockMemContextApi();
let repo = "";

beforeAll(async () => {
  process.env.MEMCONTEXT_API_URL = await api.start();
  repo = mkdtempSync(join(tmpdir(), "mc-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/Shop-Front.git"], { cwd: repo });
});
afterAll(() => api.stop());

beforeEach(() => {
  process.env.MEMCONTEXT_HOME = mkdtempSync(join(tmpdir(), "mc-home-"));
  process.env.MEMCONTEXT_API_KEY = api.apiKey;
  delete process.env.MEMCONTEXT_DISABLE;
  api.requests = [];
  api.ingested = [];
  api.memories = [
    { id: "p1", content: "User prefers pnpm over npm", category: "preference" },
    { id: "m1", content: "shopfront deploys to Railway with Nitro", category: "fact", project: "shopfront" },
    { id: "m2", content: "shopfront uses Drizzle with Postgres", category: "decision", project: "shopfront" },
  ];
  api.handoffs.clear();
});

const parse = (s: string) => JSON.parse(s) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string }; additional_context?: string; additionalContext?: string; injectSteps?: Array<{ userMessage: string }> };

describe("project detection", () => {
  it("uses the git remote name normalized like the server", () => {
    expect(repoNameFromRemote("git@github.com:acme/Shop-Front.git")).toBe("shopfront");
    expect(repoNameFromRemote("https://gitlab.com/a/b/my_app_v2/")).toBe("myappv2");
    expect(normalizeProject("My App!")).toBe("myapp");
    expect(detectProject(repo).name).toBe("shopfront");
    expect(detectProject(repo, "Override-Name").name).toBe("overridename");
  });
});

describe("input normalization", () => {
  it("maps every vendor field shape", () => {
    expect(normalizeInput({ conversation_id: "c", workspace_roots: ["/w"], prompt: "p" })).toMatchObject({ sessionId: "c", cwd: "/w", prompt: "p" });
    expect(normalizeInput({ conversationId: "a", transcriptPath: "/t", lastUserInput: "u" })).toMatchObject({ sessionId: "a", transcriptPath: "/t", prompt: "u" });
    expect(normalizeInput({ sessionId: "g", workspaceRoot: "/r", last_assistant_message: "done" })).toMatchObject({ sessionId: "g", cwd: "/r", assistant: "done" });
    expect(normalizeEvent("beforeSubmitPrompt")).toBe("prompt");
    expect(normalizeEvent("BeforeAgent")).toBe("prompt");
    expect(normalizeEvent("PreInvocation")).toBe("prompt");
    expect(normalizeEvent("agentStop")).toBe("stop");
    expect(normalizeEvent("PreCompress")).toBe("pre-compact");
    expect(normalizeEvent("nope")).toBeNull();
  });

  it("formats context for each harness family", () => {
    expect(parse(formatContext("claude-code", "session-start", "x")).hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: "x" });
    expect(parse(formatContext("gemini-cli", "prompt", "x")).hookSpecificOutput?.hookEventName).toBe("BeforeAgent");
    expect(parse(formatContext("cursor", "session-start", "x"))).toEqual({ additional_context: "x" });
    expect(parse(formatContext("copilot", "session-start", "x"))).toEqual({ additionalContext: "x" });
    expect(parse(formatContext("antigravity", "prompt", "x"))).toEqual({ injectSteps: [{ userMessage: "x" }] });
    expect(formatContext("claude-code", "prompt", "")).toBe("");
  });
});

describe("runHook", () => {
  it("session start injects memory + guide with the detected project and client header", async () => {
    const res = await runHook("claude-code", "session-start", { session_id: "s1", cwd: repo, hook_event_name: "SessionStart", source: "startup" });
    const out = parse(res.stdout).hookSpecificOutput;
    expect(out?.hookEventName).toBe("SessionStart");
    expect(out?.additionalContext).toContain("Railway");
    expect(out?.additionalContext).toContain('current project: "shopfront"');
    const req = api.requests.find((r) => r.path === "/api/memories/context");
    expect(req?.query.project).toBe("shopfront");
    expect(req?.headers["x-memcontext-client"]).toBe("claude-code");
  });

  it("prompt recall injects only memories not shown yet, and caches identical prompts", async () => {
    await runHook("claude-code", "session-start", { session_id: "s2", cwd: repo });
    const first = await runHook("claude-code", "prompt", { session_id: "s2", cwd: repo, prompt: "how do we deploy and which database?" });
    expect(first.stdout).toBe(""); // everything relevant was already shown at session start
    api.memories.push({ id: "m3", content: "Deploy previews run on every pull request", project: "shopfront" });
    const second = await runHook("claude-code", "prompt", { session_id: "s2", cwd: repo, prompt: "how do deploy previews work here?" });
    expect(parse(second.stdout).hookSpecificOutput?.additionalContext).toContain("Deploy previews");
    const before = api.requests.length;
    await runHook("claude-code", "prompt", { session_id: "s2", cwd: repo, prompt: "how do deploy previews work here?" });
    expect(api.requests.length).toBe(before);
  });

  it("skips short prompts and slash commands", async () => {
    expect((await runHook("claude-code", "prompt", { session_id: "s3", cwd: repo, prompt: "ok" })).stdout).toBe("");
    expect((await runHook("claude-code", "prompt", { session_id: "s3", cwd: repo, prompt: "/compact please do it now" })).stdout).toBe("");
    expect(api.requests).toHaveLength(0);
  });

  it("defers recall to the next post-tool hook on Cursor", async () => {
    await runHook("cursor", "session-start", { conversation_id: "c1", workspace_roots: [repo] });
    api.memories.push({ id: "m9", content: "shopfront database backups run nightly", project: "shopfront" });
    const r = await runHook("cursor", "prompt", { conversation_id: "c1", workspace_roots: [repo], prompt: "what database backups does shopfront run?" });
    expect(JSON.parse(r.stdout)).toEqual({ continue: true });
    const post = await runHook("cursor", "post-tool", { conversation_id: "c1", workspace_roots: [repo] });
    expect(parse(post.stdout).additional_context).toContain("backups run nightly");
    expect((await runHook("cursor", "post-tool", { conversation_id: "c1", workspace_roots: [repo] })).stdout).toBe("");
  });

  it("Augment gets the session-start block on the first post-tool hook; Grok never injects", async () => {
    expect((await runHook("augment", "session-start", { session_id: "a1", cwd: repo })).stdout).toBe("");
    const post = await runHook("augment", "post-tool", { session_id: "a1", cwd: repo });
    expect(parse(post.stdout).hookSpecificOutput?.additionalContext).toContain("<memcontext-guide>");
    api.requests = [];
    expect((await runHook("grok", "session-start", { sessionId: "g1", cwd: repo })).stdout).toBe("");
    expect((await runHook("grok", "post-tool", { sessionId: "g1", cwd: repo })).stdout).toBe("");
    expect(api.requests.filter((r) => r.path === "/api/memories/context")).toHaveLength(0);
  });

  it("drops deferred recall computed before the turn ended", async () => {
    const { loadSession, setPending, takePending, endTurn } = await import("../src/session.js");
    const s = loadSession("cursor", "late");
    const { saveSession } = await import("../src/session.js");
    saveSession(s);
    const computedAt = Date.now() - 10;
    endTurn(s);
    setPending(s, "pendingRecall", "stale recall", true, computedAt);
    expect(takePending(s)).toBe("");
  });

  it("blocks uploads when the account changes mid-session", async () => {
    const t = join(repo, "acct.jsonl");
    writeFileSync(t, JSON.stringify({ role: "user", content: "hello there" }));
    await runHook("claude-code", "session-start", { session_id: "sw", cwd: repo });
    const prevKey = api.apiKey;
    api.apiKey = "mc_second_account";
    process.env.MEMCONTEXT_API_KEY = "mc_second_account";
    try {
      await runHook("claude-code", "stop", { session_id: "sw", cwd: repo, transcript_path: t });
      expect(api.ingested).toHaveLength(0);
    } finally {
      api.apiKey = prevKey;
      process.env.MEMCONTEXT_API_KEY = prevKey;
    }
  });

  it("stop ingests the transcript once per change; session end sends final", async () => {
    const t = join(repo, "t.jsonl");
    writeFileSync(t, [JSON.stringify({ type: "user", message: { role: "user", content: "Remember we use Vitest" } }), JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Noted." } })].join("\n"));
    await runHook("claude-code", "session-start", { session_id: "s4", cwd: repo });
    await runHook("claude-code", "stop", { session_id: "s4", cwd: repo, transcript_path: t, last_assistant_message: "Noted." });
    await runHook("claude-code", "stop", { session_id: "s4", cwd: repo, transcript_path: t, last_assistant_message: "Noted." });
    expect(api.ingested).toHaveLength(1);
    expect(api.ingested[0]).toMatchObject({ sessionId: "s4", final: false, project: "shopfront", client: "claude-code" });
    expect(api.ingested[0]?.messages).toHaveLength(2);
    await runHook("claude-code", "session-end", { session_id: "s4", cwd: repo, transcript_path: t });
    expect(api.ingested[1]).toMatchObject({ final: true });
  });

  it("never delivers recall or uploads another app's generator session (T3 Code title via Claude Code)", async () => {
    const title = "Generate a title that will help the user recognize this T3 Code thread weeks later.\nReturn JSON with keys title and needsRefinement.\n\nUser message:\nFix the login bug";
    const t = join(repo, "title.jsonl");
    writeFileSync(t, [JSON.stringify({ type: "user", message: { role: "user", content: title } }), JSON.stringify({ type: "assistant", message: { role: "assistant", content: '{"title":"Login Bug Fix"}' } })].join("\n"));
    // SessionStart fires before any prompt exists, so the start block can't be withheld (the user's own memory).
    await runHook("claude-code", "session-start", { session_id: "t3", cwd: repo, source: "startup" });
    const before = api.requests.length;
    const res = await runHook("claude-code", "prompt", { session_id: "t3", cwd: repo, prompt: title });
    expect(res.stdout).toBe("");
    expect((await runHook("claude-code", "post-tool", { session_id: "t3", cwd: repo })).stdout).toBe("");
    await runHook("claude-code", "stop", { session_id: "t3", cwd: repo, transcript_path: t });
    await runHook("claude-code", "session-end", { session_id: "t3", cwd: repo, transcript_path: t });
    expect(api.requests.slice(before)).toHaveLength(0);
    expect(api.ingested).toHaveLength(0);
  });

  it("withholds a deferred start block from a generator turn (Augment post-tool delivery), and delivers it normally", async () => {
    // Control: a normal Augment session gets its queued start block on the first post-tool hook.
    await runHook("augment", "session-start", { conversation_id: "aug-ok", cwd: repo });
    await runHook("augment", "prompt", { conversation_id: "aug-ok", cwd: repo, prompt: "How do we deploy this service?" });
    expect((await runHook("augment", "post-tool", { conversation_id: "aug-ok", cwd: repo })).stdout).toContain("User prefers pnpm");
    // Generator: the same queued block is never delivered.
    await runHook("augment", "session-start", { conversation_id: "aug-t3", cwd: repo });
    await runHook("augment", "prompt", { conversation_id: "aug-t3", cwd: repo, prompt: "You write concise git commit messages.\nRules: imperative mood." });
    expect((await runHook("augment", "post-tool", { conversation_id: "aug-t3", cwd: repo })).stdout).toBe("");
    await runHook("augment", "stop", { conversation_id: "aug-t3", cwd: repo, last_assistant_message: "Fix login redirect" });
    expect(api.ingested.map((i) => i.sessionId)).not.toContain("aug-t3");
  });

  it("a stale hook can't take pending context after the session was marked automated", async () => {
    const { loadSession, saveSession, setPending, takePending } = await import("../src/session.js");
    await runHook("augment", "session-start", { conversation_id: "aug-race", cwd: repo });
    const stale = loadSession("augment", "aug-race");
    setPending(stale, "pendingRecall", "<memcontext-recall>x</memcontext-recall>", true, Date.now());
    // The generator prompt marks the turn; then a stale hook (loaded before that) saves its older view.
    await runHook("augment", "prompt", { conversation_id: "aug-race", cwd: repo, prompt: "You write concise git commit messages." });
    saveSession(stale);
    expect(loadSession("augment", "aug-race").helper).toBe(true);
    expect(takePending(stale)).toBe("");
  });

  it("keeps real conversations: a one-shot JSON request, and a template pasted after the first prompt", async () => {
    const oneShot = join(repo, "oneshot.jsonl");
    writeFileSync(oneShot, [JSON.stringify({ type: "user", message: { role: "user", content: "Our billing moves to Dublin. Return JSON with keys region and date." } }), JSON.stringify({ type: "assistant", message: { role: "assistant", content: "{}" } })].join("\n"));
    await runHook("claude-code", "session-start", { session_id: "one", cwd: repo, source: "startup" });
    await runHook("claude-code", "prompt", { session_id: "one", cwd: repo, prompt: "Our billing moves to Dublin. Return JSON with keys region and date." });
    await runHook("claude-code", "stop", { session_id: "one", cwd: repo, transcript_path: oneShot });
    await runHook("grok", "session-start", { sessionId: "paste", cwd: repo });
    await runHook("grok", "prompt", { sessionId: "paste", cwd: repo, prompt: "Why are T3 thread titles so short lately?" });
    await runHook("grok", "prompt", { sessionId: "paste", cwd: repo, prompt: "Generate a title that will help the user recognize this T3 Code thread weeks later. <- this is the prompt" });
    await runHook("grok", "stop", { sessionId: "paste", cwd: repo, last_assistant_message: "That template caps titles at 40 characters." });
    expect(api.ingested.map((i) => i.sessionId)).toEqual(["one", "paste"]);
  });

  it("a Codex thread whose origin isn't known yet gets no recall and no handoff", async () => {
    const unknown = join(repo, "rollout-unknown.jsonl");
    writeFileSync(unknown, `${JSON.stringify({ type: "session_meta", payload: { source: { unknown: true } } })}\n`);
    await runHook("codex", "session-start", { session_id: "cx-unk", cwd: repo, transcript_path: unknown, source: "startup" });
    const before = api.requests.length;
    expect((await runHook("codex", "prompt", { session_id: "cx-unk", cwd: repo, transcript_path: unknown, prompt: "How do we deploy the shop front?" })).stdout).toBe("");
    await runHook("codex", "post-compact", { session_id: "cx-unk", cwd: repo, transcript_path: unknown, compact_summary: "In progress: deploying the shop front; next: run the migration and verify the health check endpoint." });
    await runHook("codex", "stop", { session_id: "cx-unk", cwd: repo, transcript_path: unknown });
    expect(api.requests.slice(before)).toHaveLength(0);
  });

  it("skips Codex sub-agent threads by their rollout header, and waits while a header is unreadable", async () => {
    const rollout = join(repo, "rollout-sub.jsonl");
    writeFileSync(rollout, [
      JSON.stringify({ type: "session_meta", payload: { id: "x", source: { subagent: { thread_spawn: { parent_thread_id: "p" } } } } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Explore the auth module and report back" }] } }),
    ].join("\n"));
    await runHook("codex", "session-start", { session_id: "cx-sub", cwd: repo, transcript_path: rollout, source: "startup" });
    const res = await runHook("codex", "prompt", { session_id: "cx-sub", cwd: repo, transcript_path: rollout, prompt: "Explore the auth module and report back" });
    expect(res.stdout).toBe("");
    await runHook("codex", "stop", { session_id: "cx-sub", cwd: repo, transcript_path: rollout });
    expect(api.ingested).toHaveLength(0);
    // Header not written yet at the first stop: nothing sent; once it shows a user thread, it uploads.
    const late = join(repo, "rollout-late.jsonl");
    writeFileSync(late, "");
    await runHook("codex", "session-start", { session_id: "cx-late", cwd: repo, transcript_path: late, source: "startup" });
    await runHook("codex", "stop", { session_id: "cx-late", cwd: repo, transcript_path: late });
    expect(api.ingested).toHaveLength(0);
    const big = "x".repeat(200_000); // header lines carry base instructions and can be large
    writeFileSync(late, [
      JSON.stringify({ type: "session_meta", payload: { id: "y", source: "cli", instructions: big } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "We deploy with Fly.io" }] } }),
    ].join("\n"));
    await runHook("codex", "stop", { session_id: "cx-late", cwd: repo, transcript_path: late });
    expect(api.ingested.map((i) => i.sessionId)).toEqual(["cx-late"]);
  });

  it("appends the final reply when the transcript lags behind", async () => {
    const t = join(repo, "lag.jsonl");
    writeFileSync(t, JSON.stringify({ type: "user", message: { role: "user", content: "Set up CI please" } }));
    await runHook("claude-code", "session-start", { session_id: "s5", cwd: repo });
    await runHook("claude-code", "stop", { session_id: "s5", cwd: repo, transcript_path: t, last_assistant_message: "CI is configured with GitHub Actions." });
    expect(api.ingested[0]?.messages.at(-1)).toEqual({ role: "assistant", content: "CI is configured with GitHub Actions." });
  });

  it("builds a local transcript for harnesses without one (Grok/Devin)", async () => {
    await runHook("grok", "session-start", { sessionId: "g2", cwd: repo });
    await runHook("grok", "prompt", { sessionId: "g2", cwd: repo, prompt: "We decided to use Bun for scripts" });
    await runHook("grok", "stop", { sessionId: "g2", cwd: repo, last_assistant_message: "Okay, Bun it is." });
    expect(api.ingested[0]?.messages).toEqual([
      expect.objectContaining({ role: "user", content: "We decided to use Bun for scripts" }),
      expect.objectContaining({ role: "assistant", content: "Okay, Bun it is." }),
    ]);
  });

  it("falls back to the local log when the transcript format is unreadable, and reads Augment conversation data", async () => {
    const t = join(repo, "unknown.jsonl");
    writeFileSync(t, JSON.stringify({ kind: "weird", payload: 1 }));
    await runHook("augment", "session-start", { session_id: "au", cwd: repo });
    await runHook("augment", "prompt", { session_id: "au", cwd: repo, prompt: "Use Postgres for everything", transcript_path: t });
    await runHook("augment", "stop", { session_id: "au", cwd: repo, transcript_path: t, conversation: { userPrompt: "Use Postgres for everything", agentTextResponse: "Noted, Postgres." } });
    expect(api.ingested.at(-1)?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("never delivers deferred recall after logout", async () => {
    await runHook("cursor", "session-start", { conversation_id: "lo", workspace_roots: [repo] });
    await runHook("cursor", "prompt", { conversation_id: "lo", workspace_roots: [repo], prompt: "what database does shopfront use?" });
    delete process.env.MEMCONTEXT_API_KEY;
    expect((await runHook("cursor", "post-tool", { conversation_id: "lo", workspace_roots: [repo] })).stdout).toBe("");
  });

  it("re-sends from the start when capture switches between log and transcript", async () => {
    const t = join(repo, "switch.jsonl");
    await runHook("grok", "session-start", { sessionId: "sx", cwd: repo });
    await runHook("grok", "prompt", { sessionId: "sx", cwd: repo, prompt: "first prompt that is long enough" });
    await runHook("grok", "stop", { sessionId: "sx", cwd: repo, last_assistant_message: "first reply" });
    writeFileSync(t, [{ role: "user", content: "earlier turn" }, { role: "assistant", content: "earlier reply" }, { role: "user", content: "first prompt that is long enough" }, { role: "assistant", content: "first reply" }].map((m) => JSON.stringify(m)).join("\n"));
    api.ingested = [];
    await runHook("grok", "stop", { sessionId: "sx", cwd: repo, transcript_path: t });
    expect(api.ingested[0]?.messages.map((m) => m.content)).toEqual(["earlier turn", "earlier reply", "first prompt that is long enough", "first reply"]);
  });

  it("skips the Claude Code plugin's hooks when another app (Cursor, Grok, Droid) loads it", async () => {
    process.env.GROK_HOOK_EVENT = "SessionStart";
    try {
      expect((await runHook("claude-code", "session-start", { session_id: "dup", cwd: repo })).stdout).toBe("");
      expect(api.requests).toHaveLength(0);
    } finally {
      delete process.env.GROK_HOOK_EVENT;
    }
  });

  it("PostCompact turns the summary into the project's handoff", async () => {
    const summary = `Long summary of the work so far, covering auth and billing.\nIn progress: wiring refresh tokens — next: run pnpm test:mcp-oauth\nmore text that is long enough to count`;
    await runHook("claude-code", "session-start", { session_id: "s6", cwd: repo });
    await runHook("claude-code", "post-compact", { session_id: "s6", cwd: repo, compact_summary: summary });
    expect(api.handoffs.get("shopfront")?.content).toBe("In progress: wiring refresh tokens — next: run pnpm test:mcp-oauth");
  });

  it("PreCompact flushes with final:true and returns summary instructions on Claude Code", async () => {
    const t = join(repo, "pc.jsonl");
    writeFileSync(t, JSON.stringify({ role: "user", content: "big task" }));
    await runHook("claude-code", "session-start", { session_id: "s7", cwd: repo });
    const res = await runHook("claude-code", "pre-compact", { session_id: "s7", cwd: repo, transcript_path: t });
    expect(res.stdout).toContain("In progress:");
    expect(api.ingested[0]?.final).toBe(true);
  });

  it("is a silent no-op when disabled, unauthenticated, or the API fails", async () => {
    process.env.MEMCONTEXT_DISABLE = "1";
    expect((await runHook("claude-code", "session-start", { session_id: "x", cwd: repo })).stdout).toBe("");
    delete process.env.MEMCONTEXT_DISABLE;
    delete process.env.MEMCONTEXT_API_KEY;
    const unauth = await runHook("claude-code", "session-start", { session_id: "x", cwd: repo });
    expect(unauth.stdout).toContain("memcontext-plugin login");
    expect((await runHook("claude-code", "prompt", { session_id: "x", cwd: repo, prompt: "a long enough prompt here" })).stdout).toBe("");
    process.env.MEMCONTEXT_API_KEY = "mc_wrong";
    expect((await runHook("claude-code", "session-start", { session_id: "y", cwd: repo })).stdout).toBe("");
  });

  it("respects the per-repo .memcontext/config.json switch and project override", async () => {
    mkdirSync(join(repo, ".memcontext"), { recursive: true });
    writeFileSync(join(repo, ".memcontext", "config.json"), JSON.stringify({ project: "custom-name", recallOnPrompt: false }));
    try {
      await runHook("claude-code", "session-start", { session_id: "s8", cwd: repo });
      expect(api.requests[0]?.query.project).toBe("customname");
      expect((await runHook("claude-code", "prompt", { session_id: "s8", cwd: repo, prompt: "something long enough to recall" })).stdout).toBe("");
    } finally {
      writeFileSync(join(repo, ".memcontext", "config.json"), "{}");
    }
  });

  it("finalizes stale sessions on the next session start", async () => {
    const t = join(repo, "stale.jsonl");
    writeFileSync(t, JSON.stringify({ role: "user", content: "old session message" }));
    await runHook("claude-code", "session-start", { session_id: "old", cwd: repo });
    await runHook("claude-code", "stop", { session_id: "old", cwd: repo, transcript_path: t });
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = join(process.env.MEMCONTEXT_HOME ?? "", "sessions");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as { lastSeen: number };
      s.lastSeen = Date.now() - 2 * 60 * 60_000;
      writeFileSync(join(dir, f), JSON.stringify(s));
    }
    api.ingested = [];
    const { recoverStaleSessions } = await import("../src/hook.js");
    expect(await recoverStaleSessions("new")).toBe(1);
    expect(api.ingested).toEqual([expect.objectContaining({ sessionId: "old", final: true })]);
  });

  it("Codex threads with an unknown origin never starve recovery of other sessions", async () => {
    for (let i = 0; i < 6; i++) {
      const r = join(repo, `unk-${i}.jsonl`);
      writeFileSync(r, `${JSON.stringify({ type: "session_meta", payload: { source: "unknown" } })}\n`);
      await runHook("codex", "session-start", { session_id: `unk-${i}`, cwd: repo, transcript_path: r, source: "startup" });
    }
    const t = join(repo, "stale-ok.jsonl");
    writeFileSync(t, JSON.stringify({ role: "user", content: "the real session that must be recovered" }));
    await runHook("claude-code", "session-start", { session_id: "ok", cwd: repo });
    await runHook("claude-code", "stop", { session_id: "ok", cwd: repo, transcript_path: t });
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = join(process.env.MEMCONTEXT_HOME ?? "", "sessions");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const st = JSON.parse(readFileSync(join(dir, f), "utf8")) as { lastSeen: number; sessionId: string };
      // Recovery picks the newest stale sessions first: the unknown Codex threads are newer.
      st.lastSeen = Date.now() - (st.sessionId === "ok" ? 5 : 2) * 60 * 60_000;
      writeFileSync(join(dir, f), JSON.stringify(st));
    }
    api.ingested = [];
    const { recoverStaleSessions } = await import("../src/hook.js");
    await recoverStaleSessions("new");
    expect(api.ingested.map((i) => i.sessionId)).toEqual(["ok"]);
  });
});
