import { afterEach, beforeEach, describe, expect, it } from "vitest";
import plugin from "../src/index.js";
import type { V1Config, V1Hooks, V1MessageWithParts, V1TextPart, V2Context, V2ContextEvent, V2Event, V2Hooks, V2McpConfig, V2SessionMessage, V2SkillInfo } from "../src/types.js";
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

function fakeV2(messages: V2SessionMessage[]) {
  const hooks: { [K in keyof V2Hooks]?: (event: V2Hooks[K]) => Promise<void> | void } = {};
  const mcp = new Map<string, V2McpConfig>();
  const skills = new Map<string, V2SkillInfo>();
  const stream = eventStream();
  const reg = { dispose: async () => undefined };
  const ctx: V2Context = {
    location: { directory: "/tmp/not-a-repo" },
    options: { project: "demo", captureDelayMs: 0 },
    session: {
      hook: async (name, callback) => {
        (hooks as Record<string, unknown>)[name] = callback;
        return reg;
      },
      context: async () => messages,
    },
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
    client: { session: { messages: async () => ({ data: messages }) } },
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

  it("stays silent when MemContext is unreachable", async () => {
    api.restore();
    api = mockApi({ status: 500 });
    const hooks = await plugin.server(fakeV1([]), { project: "demo" });
    const parts: V1TextPart[] = [{ type: "text", text: "a reasonably long prompt here" }];
    await hooks["chat.message"]?.({ sessionID: "ses_9" }, { message: { id: "m" }, parts });
    expect(parts).toHaveLength(1);
  });
});
