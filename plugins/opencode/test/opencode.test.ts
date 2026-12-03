import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";
import type { V1Config, V1Hooks, V1MessageWithParts, V1TextPart, V2Context, V2ContextEvent, V2Event, V2Hooks, V2McpConfig, V2RequestMessage, V2SessionInfo, V2SessionMessage, V2SkillInfo, V2ToolEditor } from "../src/types.js";
import { flush, mockApi, type MockApi } from "../../../packages/core/test/helpers/mock-api.js";

let api: MockApi;
beforeEach(() => {
  api = mockApi();
});
afterEach(() => api.restore());

/** Push-driven async iterable standing in for ctx.event.subscribe(). */
function eventStream() {
  const queue: V2Event[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const iterable: AsyncIterable<V2Event> = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        const next = queue.shift();
        if (next) yield next;
        else await new Promise<void>((r) => (wake = r));
      }
    },
  };
  return {
    iterable,
    emit(event: V2Event) {
      queue.push(event);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
  };
}

function fakeV2(
  messages: V2SessionMessage[],
  extra: { sessions?: Record<string, V2SessionInfo>; tools?: Array<{ id: string; options?: Record<string, unknown> }>; get?: (sessionID: string) => Promise<V2SessionInfo | undefined> } = {},
) {
  const hooks: { [K in keyof V2Hooks]?: (event: V2Hooks[K]) => Promise<void> | void } = {};
  const mcp = new Map<string, V2McpConfig>();
  const skills = new Map<string, V2SkillInfo>();
  const stream = eventStream();
  const reg = { dispose: async () => undefined };
  const toolList = extra.tools;
  const ctx: V2Context = {
    location: { directory: "/tmp/not-a-repo" },
    options: { project: "demo", captureDelayMs: 0 },
    session: {
      hook: async (name, callback) => {
        (hooks as Record<string, unknown>)[name] = callback;
        return reg;
      },
      context: async () => messages,
      get: async ({ sessionID }) => (extra.get ? extra.get(sessionID) : (extra.sessions?.[sessionID] ?? { id: sessionID, title: "New session" })),
    },
    ...(toolList
      ? {
          tool: {
            list: async () => toolList,
            transform: async (cb: (editor: V2ToolEditor) => void) => {
              cb({
                get: (id) => toolList.find((t) => t.id === id),
                update: (id, fn) => {
                  const t = toolList.find((x) => x.id === id);
                  if (t) fn(t);
                },
              });
              return reg;
            },
          },
        }
      : {}),
    mcp: {
      transform: async (cb) => {
        cb({ list: () => [...mcp.entries()], get: (n) => mcp.get(n), set: (n, c) => void mcp.set(n, c) });
        return reg;
      },
    },
    skill: {
      transform: async (cb) => {
        cb({ get: (id) => skills.get(id), add: (s) => void skills.set(s.id, s) });
        return reg;
      },
    },
    event: { subscribe: () => stream.iterable },
  };
  return { ctx, hooks, mcp, skills, stream };
}

describe("OpenCode V2", () => {
  it("registers the MCP server and skills", async () => {
    const f = fakeV2([]);
    const cleanup = await plugin.setup(f.ctx);
    expect(f.mcp.get("memcontext")).toEqual({ type: "remote", url: "https://mcp.memcontext.in/mcp" });
    expect([...f.skills.keys()]).toEqual(expect.arrayContaining(["memcontext", "memcontext-handoff", "memcontext-index"]));
    expect(f.skills.get("memcontext")?.content).toContain("# MemContext memory");
    f.stream.close();
    await cleanup();
  });

  it("does not override a user-configured memcontext server", async () => {
    const f = fakeV2([]);
    f.mcp.set("mine", { type: "remote", url: "https://mcp.memcontext.in/mcp/" });
    const cleanup = await plugin.setup(f.ctx);
    expect(f.mcp.has("memcontext")).toBe(false);
    f.stream.close();
    await cleanup();
  });

  it("injects the session block and prompt recall into system on every agent call", async () => {
    const f = fakeV2([]);
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_1", prompt: { text: "how do we deploy the api server?" } });
    const first: V2ContextEvent = { sessionID: "ses_1", system: [{ type: "text", text: "core" }] };
    await f.hooks.context?.(first);
    expect(first.system).toHaveLength(3);
    expect(first.system[1]?.text).toContain("User prefers pnpm.");
    expect(first.system[1]?.text).toContain("<memcontext-guide>");
    expect(first.system[2]?.text).toContain("<memcontext-recall>");
    // Tool continuation in the same turn keeps the same blocks without new API calls.
    const contextsBefore = api.contexts().length;
    const second: V2ContextEvent = { sessionID: "ses_1", system: [] };
    await f.hooks.context?.(second);
    expect(second.system.map((p) => p.text)).toEqual([first.system[1]?.text, first.system[2]?.text]);
    expect(api.contexts().length).toBe(contextsBefore);
    f.stream.close();
    await cleanup();
  });

  it("attaches recall to its own user message so earlier turns are re-sent byte-identical (prompt cache)", async () => {
    const f = fakeV2([]);
    const cleanup = await plugin.setup(f.ctx);
    const user = (id: string, text: string): V2RequestMessage => ({ id, role: "user", content: [{ type: "text", text }] });
    // Turn 1, two model steps (the second is a tool continuation).
    await f.hooks.prompt?.({ sessionID: "ses_c", messageID: "msg_u1", prompt: { text: "how do we deploy the api server?" } });
    const step1: V2ContextEvent = { sessionID: "ses_c", system: [{ type: "text", text: "core" }], messages: [user("msg_u1", "how do we deploy the api server?")] };
    await f.hooks.context?.(step1);
    expect(step1.system).toHaveLength(2); // core + stable session block only, no per-turn recall
    expect(step1.system[1]?.text).toContain("<memcontext-guide>");
    const firstContent = JSON.stringify(step1.messages?.[0]);
    expect(firstContent).toContain("<memcontext-recall>");
    const step2: V2ContextEvent = { sessionID: "ses_c", system: [], messages: [user("msg_u1", "how do we deploy the api server?"), { role: "assistant", content: [{ type: "text", text: "Checking." }] }, { role: "tool", content: [] }] };
    await f.hooks.context?.(step2);
    expect(JSON.stringify(step2.messages?.[0])).toBe(firstContent);
    // Turn 2: the earlier message keeps exactly the same block, the new one gets its own.
    await f.hooks.prompt?.({ sessionID: "ses_c", messageID: "msg_u2", prompt: { text: "and which database does billing use?" } });
    const turn2: V2ContextEvent = { sessionID: "ses_c", system: [], messages: [user("msg_u1", "how do we deploy the api server?"), { role: "assistant", content: [{ type: "text", text: "Done." }] }, user("msg_u2", "and which database does billing use?")] };
    await f.hooks.context?.(turn2);
    expect(JSON.stringify(turn2.messages?.[0])).toBe(firstContent);
    expect(JSON.stringify(turn2.messages?.[2])).toContain("<memcontext-recall>");
    expect(turn2.system.map((p) => p.text).join("")).not.toContain("<memcontext-recall>");
    f.stream.close();
    await cleanup();
  });

  it("leaves sub-agent and T3 helper sessions alone: no memory, no capture", async () => {
    const messages: V2SessionMessage[] = [
      { type: "user", id: "msg_1", text: "Generate a title for this thread. Rules: 3-8 words." },
      { type: "assistant", id: "msg_2", content: [{ type: "text", text: '{"title":"Fix login"}' }] },
    ];
    const f = fakeV2(messages, {
      sessions: {
        ses_child: { id: "ses_child", parentID: "ses_parent", title: "Review diff" },
        ses_title: { id: "ses_title", title: "T3 Code generateThreadTitle" },
      },
    });
    const cleanup = await plugin.setup(f.ctx);
    for (const sessionID of ["ses_child", "ses_title"]) {
      await f.hooks.prompt?.({ sessionID, messageID: "msg_1", prompt: { text: "Generate a title for this thread. Rules: 3-8 words." } });
      const event: V2ContextEvent = { sessionID, system: [], messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "x" }] }] };
      await f.hooks.context?.(event);
      expect(event.system).toHaveLength(0);
      expect(JSON.stringify(event.messages)).not.toContain("memcontext");
      f.stream.emit({ type: "session.execution.succeeded", data: { sessionID } });
      f.stream.emit({ type: "session.deleted", data: { sessionID } });
    }
    await flush(30);
    expect(api.contexts()).toHaveLength(0);
    expect(api.ingests()).toHaveLength(0);
    f.stream.close();
    await cleanup();
  });

  it("treats a failed session lookup as unknown (no memory) and decides on the next hook", async () => {
    let calls = 0;
    const f = fakeV2([], {
      get: async (sessionID) => {
        calls++;
        if (calls === 1) throw new Error("host busy");
        return { id: sessionID, parentID: "ses_parent" };
      },
    });
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_u", messageID: "msg_1", prompt: { text: "explore the auth middleware" } });
    const first: V2ContextEvent = { sessionID: "ses_u", system: [], messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "x" }] }] };
    await f.hooks.context?.(first);
    expect(first.system).toHaveLength(0);
    const second: V2ContextEvent = { sessionID: "ses_u", system: [] };
    await f.hooks.context?.(second);
    expect(second.system).toHaveLength(0);
    expect(calls).toBe(2);
    expect(api.contexts()).toHaveLength(0);
    f.stream.close();
    await cleanup();
  });

  it("binds a new session to the account signed in when the prompt arrives, not after the lookup", async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const lookupStarted = new Promise<void>((r) => (started = r));
    const f = fakeV2([], {
      get: (sessionID) =>
        new Promise((r) => {
          release = () => r({ id: sessionID, title: "New session" });
          started?.();
        }),
    });
    const cleanup = await plugin.setup(f.ctx);
    const admitted = f.hooks.prompt?.({ sessionID: "ses_acct", messageID: "msg_1", prompt: { text: "what did we decide about billing?" } });
    await lookupStarted;
    process.env.MEMCONTEXT_API_KEY = "mc_other_account_key";
    release?.();
    await admitted;
    const event: V2ContextEvent = { sessionID: "ses_acct", system: [], messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "x" }] }] };
    await f.hooks.context?.(event);
    // Classified eligible, but bound to the first account: nothing from the second account is fetched or shown.
    expect(api.contexts().filter((c) => c.query.get("query"))).toHaveLength(0);
    expect(JSON.stringify(event)).not.toContain("<memcontext-recall>");
    f.stream.close();
    await cleanup();
  });

  it("records an opt-out in force when a step starts, even if capture is turned on during the lookup", async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const lookupStarted = new Promise<void>((r) => (started = r));
    const messages: V2SessionMessage[] = [{ type: "user", id: "msg_1", text: "resume the refactor" }, { type: "assistant", id: "msg_2", content: [{ type: "text", text: "ok" }] }];
    const f = fakeV2(messages, {
      get: (sessionID) =>
        new Promise((r) => {
          release = () => r({ id: sessionID, title: "New session" });
          started?.();
        }),
    });
    const cleanup = await plugin.setup(f.ctx);
    process.env.MEMCONTEXT_CAPTURE = "0";
    const step = f.hooks.context?.({ sessionID: "ses_pol", system: [] });
    await lookupStarted;
    delete process.env.MEMCONTEXT_CAPTURE;
    release?.();
    await step;
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_pol" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(0);
    // The step ran with capture off, so the session is out of capture for good.
    const { isDenied } = await import("@memcontext/plugin-core");
    expect(isDenied("opencode", "ses_pol")).toBe(true);
    f.stream.close();
    await cleanup();
  });

  it("fails closed on a host without a session lookup", async () => {
    const f = fakeV2([{ type: "user", id: "msg_1", text: "explore the auth module" }]);
    delete (f.ctx.session as { get?: unknown }).get;
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_noget", messageID: "msg_1", prompt: { text: "explore the auth module" } });
    const event: V2ContextEvent = { sessionID: "ses_noget", system: [], messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "x" }] }] };
    await f.hooks.context?.(event);
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_noget" } });
    await flush(20);
    expect(event.system).toHaveLength(0);
    expect(api.calls).toHaveLength(0);
    f.stream.close();
    await cleanup();
  });

  it("keeps a queued prompt's recall for its own request", async () => {
    const f = fakeV2([]);
    const cleanup = await plugin.setup(f.ctx);
    const user = (id: string, text: string): V2RequestMessage => ({ id, role: "user", content: [{ type: "text", text }] });
    await f.hooks.prompt?.({ sessionID: "ses_q", messageID: "msg_a", prompt: { text: "first question about deploys" } });
    await f.hooks.prompt?.({ sessionID: "ses_q", messageID: "msg_b", prompt: { text: "second, longer question about the billing database" } });
    const a: V2ContextEvent = { sessionID: "ses_q", system: [], messages: [user("msg_a", "first question about deploys")] };
    await f.hooks.context?.(a);
    expect(JSON.stringify(a.messages)).toContain("deploys");
    expect(JSON.stringify(a.messages)).not.toContain("second, longer");
    expect(a.system.map((p) => p.text).join("")).not.toContain("<memcontext-recall>");
    const b: V2ContextEvent = { sessionID: "ses_q", system: [], messages: [user("msg_a", "first question about deploys"), user("msg_b", "second, longer question about the billing database")] };
    await f.hooks.context?.(b);
    expect(JSON.stringify(b.messages?.[1])).toContain("<memcontext-recall>");
    f.stream.close();
    await cleanup();
  });

  it("never rewrites history: stops adding recall at the budget and appends idempotently", async () => {
    const f = fakeV2([]);
    const cleanup = await plugin.setup(f.ctx);
    const history: V2RequestMessage[] = [];
    let firstBlock = "";
    let firstSystem = "";
    for (let i = 0; i < 52; i++) {
      const text = `question number ${i} about subsystem ${"x".repeat(i)}`;
      history.push({ id: `msg_${i}`, role: "user", content: [{ type: "text", text }] });
      await f.hooks.prompt?.({ sessionID: "ses_long", messageID: `msg_${i}`, prompt: { text } });
      // The host builds fresh message objects for every request.
      const request = history.map((m) => ({ ...m, content: [...(m.content as unknown[])] }));
      const event: V2ContextEvent = { sessionID: "ses_long", system: [], messages: request };
      await f.hooks.context?.(event);
      // Past the budget the system prefix must not change either (no `system` fallback).
      if (i === 0) firstSystem = JSON.stringify(event.system);
      expect(JSON.stringify(event.system)).toBe(firstSystem);
      if (i === 0) firstBlock = JSON.stringify(request[0]);
      expect(JSON.stringify(request[0])).toBe(firstBlock);
      if (i === 51) {
        expect(JSON.stringify(request[50])).not.toContain("<memcontext-recall>");
        expect(JSON.stringify(request[49])).toContain("<memcontext-recall>");
      }
    }
    // A host that reuses the same message object across steps gets the block once.
    const reused: V2RequestMessage = { id: "msg_0", role: "user", content: [{ type: "text", text: "q" }] };
    const original = reused.content;
    await f.hooks.context?.({ sessionID: "ses_long", system: [], messages: [reused] });
    await f.hooks.context?.({ sessionID: "ses_long", system: [], messages: [reused] });
    expect((reused.content as unknown[]).length).toBe(2);
    expect((original as unknown[]).length).toBe(1);
    f.stream.close();
    await cleanup();
  });

  it("pins each tool once it appears, even when they register at different times", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const tools: Array<{ id: string; options: Record<string, unknown> }> = [{ id: "memcontext_save_memory", options: { codemode: true } }];
      const f = fakeV2([], { tools });
      const cleanup = await plugin.setup(f.ctx);
      await vi.advanceTimersByTimeAsync(10);
      expect(tools[0]?.options.codemode).toEqual({ pinned: true });
      tools.push({ id: "memcontext_search_memory", options: { codemode: true } });
      await vi.advanceTimersByTimeAsync(3100);
      expect(tools[1]?.options.codemode).toEqual({ pinned: true });
      f.stream.close();
      await cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins search_memory and save_memory in the Code Mode catalog and names the call path in the guide", async () => {
    const tools = [
      { id: "memcontext_search_memory", options: { namespace: "memcontext", codemode: true } },
      { id: "memcontext_save_memory", options: { namespace: "memcontext", codemode: true } },
      { id: "memcontext_delete_memory", options: { namespace: "memcontext", codemode: true } },
    ];
    const f = fakeV2([], { tools });
    const cleanup = await plugin.setup(f.ctx);
    await flush(10);
    expect(tools.map((t) => t.options.codemode)).toEqual([{ pinned: true }, { pinned: true }, true]);
    await f.hooks.prompt?.({ sessionID: "ses_g", prompt: { text: "hello there, what next?" } });
    const event: V2ContextEvent = { sessionID: "ses_g", system: [] };
    await f.hooks.context?.(event);
    expect(event.system[0]?.text).toContain("tools.memcontext.search_memory({ query, project })");
    f.stream.close();
    await cleanup();
  });

  it("captures the transcript after a turn and saves the compaction summary as handoff", async () => {
    const messages: V2SessionMessage[] = [
      { type: "user", id: "msg_1", text: "Switch the API to Hono", time: { created: 1_700_000_000_000 } },
      { type: "synthetic", id: "msg_2" },
      { type: "assistant", id: "msg_3", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Done, migrated." }, { type: "tool" }] },
    ];
    const f = fakeV2(messages);
    const cleanup = await plugin.setup(f.ctx);
    // Events from another location (a session this instance never saw) are ignored.
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_other" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(0);
    await f.hooks.prompt?.({ sessionID: "ses_v2", prompt: { text: "Switch the API to Hono" } });
    await f.hooks.context?.({ sessionID: "ses_v2", system: [] });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_v2" } });
    await flush(20);
    const ingest = api.ingests()[0];
    expect(ingest?.body).toMatchObject({ sessionId: "ses_v2", final: false, project: "demo", client: "opencode" });
    expect(ingest?.body?.messages).toEqual([
      { role: "user", content: "Switch the API to Hono", at: new Date(1_700_000_000_000).toISOString() },
      { role: "assistant", content: "Done, migrated." },
    ]);
    f.stream.emit({ type: "session.compaction.ended", data: { sessionID: "ses_v2", text: "Migrating the API from Express to Hono; routes done, next is the auth middleware and the test suite." } });
    await flush(20);
    const handoff = api.calls.find((c) => c.path === "/api/memories/handoff");
    expect(String(handoff?.body?.content)).toContain("Migrating the API");
    // A normal next turn here (prompt hook + a model step through the context hook) uploads.
    await f.hooks.prompt?.({ sessionID: "ses_v2", prompt: { text: "Now add rate limiting" } });
    await f.hooks.context?.({ sessionID: "ses_v2", system: [] });
    messages.push({ type: "user", id: "msg_u2", text: "Now add rate limiting" }, { type: "assistant", id: "msg_a2", content: [{ type: "text", text: "Added." }] });
    const n0 = api.ingests().length;
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_v2" } });
    await flush(20);
    expect(api.ingests().length).toBe(n0 + 1);
    // The session comes back with a turn this instance never admitted (asked in another workspace): no upload.
    const before = api.ingests().length;
    messages.push({ type: "user", id: "msg_4", text: "asked while the session was in an opted-out workspace" }, { type: "assistant", id: "msg_5", content: [{ type: "text", text: "ok" }] });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_v2" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(before);
    f.stream.close();
    await cleanup();
  });

  it("binds admissions to message ids and never uploads a session that was moved", async () => {
    const messages: V2SessionMessage[] = [
      { type: "user", id: "msg_a", text: "[redacted by another plugin]" },
      { type: "assistant", id: "msg_b", content: [{ type: "text", text: "ok" }] },
    ];
    const f = fakeV2(messages);
    const cleanup = await plugin.setup(f.ctx);
    // The stored text differs from the prompt (rewritten later), but the message id ties them together.
    await f.hooks.prompt?.({ sessionID: "ses_id", messageID: "msg_a", prompt: { text: "my token is abc" } });
    f.stream.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_id", inboxID: "msg_a" } });
    await f.hooks.context?.({ sessionID: "ses_id", system: [] });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_id" } });
    await flush(20);
    expect(api.ingests().map((c) => c.body?.sessionId)).toEqual(["ses_id"]);
    // A move is recorded in the history: nothing more is uploaded for this session.
    messages.push({ type: "location-switched", id: "msg_c" }, { type: "user", id: "msg_d", text: "asked elsewhere" });
    await f.hooks.prompt?.({ sessionID: "ses_id", messageID: "msg_e", prompt: { text: "back here" } });
    f.stream.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_id", inboxID: "msg_e" } });
    messages.push({ type: "user", id: "msg_e", text: "back here" });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_id" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(1);
    f.stream.close();
    await cleanup();
  });

  it("a compaction it didn't watch (plugin off) stops the session from uploading", async () => {
    const messages: V2SessionMessage[] = [{ type: "user", id: "msg_p", text: "first" }, { type: "assistant", id: "msg_q", content: [{ type: "text", text: "ok" }] }];
    const f = fakeV2(messages);
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_cmp", messageID: "msg_p", prompt: { text: "first" } });
    f.stream.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_cmp", inboxID: "msg_p" } });
    await f.hooks.context?.({ sessionID: "ses_cmp", system: [] });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_cmp" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(1);
    messages.splice(0, messages.length, { type: "compaction", id: "msg_c1", status: "completed" }, { type: "user", id: "msg_r", text: "next" });
    await f.hooks.prompt?.({ sessionID: "ses_cmp", messageID: "msg_r", prompt: { text: "next" } });
    f.stream.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_cmp", inboxID: "msg_r" } });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_cmp" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(1);
    f.stream.close();
    await cleanup();
  });

  it("with step events, a credit covers only the exact reply its step announced", async () => {
    const messages: V2SessionMessage[] = [{ type: "user", id: "msg_s1", text: "hello" }, { type: "assistant", id: "msg_s2", content: [{ type: "text", text: "hi" }] }];
    const f = fakeV2(messages);
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_step", messageID: "msg_s1", prompt: { text: "hello" } });
    f.stream.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_step", inboxID: "msg_s1" } });
    await f.hooks.context?.({ sessionID: "ses_step", system: [] });
    f.stream.emit({ type: "session.step.started", data: { sessionID: "ses_step", assistantMessageID: "msg_s2" } });
    // A tool-only step leaves a credit bound to its own (text-less) reply id.
    await f.hooks.context?.({ sessionID: "ses_step", system: [] });
    f.stream.emit({ type: "session.step.started", data: { sessionID: "ses_step", assistantMessageID: "msg_tool" } });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_step" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(1);
    // A reply written elsewhere can't spend that spare credit.
    messages.push({ type: "assistant", id: "msg_x", content: [{ type: "text", text: "written while capture was off" }] });
    f.stream.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_step" } });
    await flush(20);
    expect(api.ingests()).toHaveLength(1);
    f.stream.close();
    await cleanup();
  });

  it("adds memory to the compaction request and finalizes the transcript", async () => {
    const f = fakeV2([{ type: "user", id: "msg_1", text: "Keep going with the refactor" }]);
    const cleanup = await plugin.setup(f.ctx);
    await f.hooks.prompt?.({ sessionID: "ses_2", prompt: { text: "Keep going with the refactor" } });
    const event: V2ContextEvent = { sessionID: "ses_2", system: [] };
    await f.hooks.compaction?.(event);
    expect(event.system[0]?.text).toContain("<memcontext>");
    expect(api.ingests().at(-1)?.body).toMatchObject({ sessionId: "ses_2", final: true });
    f.stream.close();
    await cleanup();
  });
});

function fakeV1(messages: V1MessageWithParts[]) {
  return {
    client: { session: { messages: async () => ({ data: messages }), get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, title: "New session" } }) } },
    directory: "/tmp/not-a-repo",
  };
}

describe("OpenCode V1 / Kilo", () => {
  it("adds the MCP server and skills path through the config hook", async () => {
    const hooks: V1Hooks = await plugin.server(fakeV1([]), { project: "demo" });
    const config: V1Config = {};
    await hooks.config?.(config);
    expect(config.mcp?.memcontext).toEqual({ type: "remote", url: "https://mcp.memcontext.in/mcp", enabled: true });
    expect(config.skills?.paths?.[0]).toMatch(/skills$/);
  });

  it("adds recall as a synthetic part and the session block to the system prompt", async () => {
    const hooks = await plugin.server(fakeV1([]), { project: "demo" });
    const parts: V1TextPart[] = [{ type: "text", text: "what database did we pick for billing?" }];
    await hooks["chat.message"]?.({ sessionID: "ses_1" }, { message: { id: "msg_1" }, parts });
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({ type: "text", synthetic: true, sessionID: "ses_1", messageID: "msg_1" });
    expect(parts[1]?.text).toContain("<memcontext-recall>");
    expect(parts[1]?.id).toMatch(/^prt_/);
    const system: string[] = [];
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "ses_1" }, { system });
    expect(system[0]).toContain("User prefers pnpm.");
  });

  it("captures on session.idle (skipping synthetic parts) and finalizes on delete", async () => {
    const messages: V1MessageWithParts[] = [
      { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "Add rate limiting" }, { type: "text", text: "<memcontext-recall>x</memcontext-recall>", synthetic: true }] },
      { info: { id: "m2", role: "assistant" }, parts: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "Added." }] },
    ];
    const hooks = await plugin.server(fakeV1(messages), { project: "demo", captureDelayMs: 0 });
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } });
    await flush(20);
    expect(api.ingests()[0]?.body?.messages).toEqual([
      { role: "user", content: "Add rate limiting" },
      { role: "assistant", content: "Added." },
    ]);
    await hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: "ses_1" } } } });
    expect(api.ingests().at(-1)?.body).toMatchObject({ final: true });
  });

  it("adds compaction context and saves the summary handoff after compaction", async () => {
    const messages: V1MessageWithParts[] = [
      { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "Refactor auth" }] },
      { info: { id: "m2", role: "assistant", summary: true }, parts: [{ type: "text", text: "Summary: refactoring auth to Better Auth; sessions done, next is the OAuth consent page and its tests." }] },
    ];
    const hooks = await plugin.server(fakeV1(messages), { project: "demo" });
    const output = { context: [] as string[] };
    await hooks["experimental.session.compacting"]?.({ sessionID: "ses_1" }, output);
    expect(output.context[0]).toContain("<memcontext>");
    await hooks.event?.({ event: { type: "session.compacted", properties: { sessionID: "ses_1" } } });
    const handoff = api.calls.find((c) => c.path === "/api/memories/handoff");
    expect(String(handoff?.body?.content)).toContain("Better Auth");
  });

  it("skips sub-agent sessions entirely", async () => {
    const messages: V1MessageWithParts[] = [{ info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "Map the auth middleware for the parent agent" }] }];
    const input = { client: { session: { messages: async () => ({ data: messages }), get: async () => ({ data: { id: "ses_k", parentID: "ses_p" } }) } }, directory: "/tmp/not-a-repo" };
    const hooks = await plugin.server(input, { project: "demo", captureDelayMs: 0 });
    const parts: V1TextPart[] = [{ type: "text", text: "Map the auth middleware for the parent agent" }];
    await hooks["chat.message"]?.({ sessionID: "ses_k" }, { message: { id: "m1" }, parts });
    const system: string[] = [];
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "ses_k" }, { system });
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "ses_k" } } });
    await hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: "ses_k" } } } });
    await flush(20);
    expect(parts).toHaveLength(1);
    expect(system).toHaveLength(0);
    expect(api.calls).toHaveLength(0);
  });

  it("stays silent when MemContext is unreachable", async () => {
    api.restore();
    api = mockApi({ status: 500 });
    const hooks = await plugin.server(fakeV1([]), { project: "demo" });
    const parts: V1TextPart[] = [{ type: "text", text: "a reasonably long prompt here" }];
    await hooks["chat.message"]?.({ sessionID: "ses_9" }, { message: { id: "m" }, parts });
    expect(parts).toHaveLength(1);
  });
});
