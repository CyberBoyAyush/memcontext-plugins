import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import memcontext from "../src/memcontext.js";
import type { AgentEndEvent, AgentStartEvent, AgentStartResult, PluginAPI, PluginEventContext, ThreadMessage } from "../src/amp-types.js";
import { flush, mockApi, type MockApi } from "../../../packages/core/test/helpers/mock-api.js";

let api: MockApi;
let cache: string;
beforeEach(() => {
  api = mockApi();
  process.env.MEMCONTEXT_PROJECT = "demo";
  cache = mkdtempSync(join(tmpdir(), "amp-cache-"));
});
afterEach(() => {
  api.restore();
  rmSync(cache, { recursive: true, force: true });
});

async function load(threadMessages?: ThreadMessage[]) {
  let start: ((e: AgentStartEvent, c: PluginEventContext) => Promise<AgentStartResult> | AgentStartResult) | undefined;
  let end: ((e: AgentEndEvent, c: PluginEventContext) => Promise<void> | void) | undefined;
  const skills: string[] = [];
  const disposers: Array<() => void | Promise<void>> = [];
  const sub = { unsubscribe: () => undefined };
  const amp: PluginAPI = {
    logger: { log: () => undefined },
    system: { workspaceRoot: null, cacheDirectory: cache },
    helpers: { filePathFromURI: (u) => u.replace(/^file:\/\//, "") },
    on: ((event: string, handler: never) => {
      if (event === "agent.start") start = handler;
      if (event === "agent.end") end = handler;
      return sub;
    }) as PluginAPI["on"],
    registerSkill: async ({ path }) => {
      skills.push(path);
      return sub;
    },
    onDispose: (cb) => {
      disposers.push(cb);
      return sub;
    },
  };
  await memcontext(amp);
  const ctx = (messages?: ThreadMessage[]): PluginEventContext => ({
    logger: { log: () => undefined },
    thread: {
      id: "T-1",
      ...(messages
        ? { messages: async (o) => messages.slice(o?.offset ?? 0, (o?.offset ?? 0) + (o?.limit ?? 20)) }
        : {}),
    },
  });
  return { start: start!, end: end!, skills, disposers, ctx: ctx(threadMessages) };
}

describe("Amp plugin", () => {
  it("writes the bundled skills to the cache dir and registers them", async () => {
    const p = await load();
    expect(p.skills.map((s) => s.split("/").pop()).sort()).toEqual(["memcontext", "memcontext-handoff", "memcontext-index"]);
    const core = join(cache, "skills", "memcontext");
    expect(readFileSync(join(core, "SKILL.md"), "utf8")).toContain("name: memcontext");
    expect(JSON.parse(readFileSync(join(core, "mcp.json"), "utf8"))).toEqual({ memcontext: { url: "https://mcp.memcontext.in/mcp" } });
    expect(existsSync(join(cache, "skills", "memcontext-index", "mcp.json"))).toBe(false);
  });

  it("appends the session block on the first turn and only new recall later", async () => {
    const p = await load();
    const first = await p.start({ thread: { id: "T-1" }, message: "how do we deploy the api server?" }, p.ctx);
    expect(first.message?.display).toBe(false);
    expect(first.message?.content).toContain("User prefers pnpm.");
    expect(first.message?.content).toContain("<memcontext-recall>");
    const second = await p.start({ thread: { id: "T-1" }, message: "ok" }, p.ctx);
    expect(second).toEqual({});
  });

  it("ingests the full thread at agent.end without blocking the turn", async () => {
    const thread: ThreadMessage[] = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      id: i,
      content: i % 2 ? [{ type: "thinking" }, { type: "text", text: `answer ${i}` }] : [{ type: "text", text: `question ${i} <memcontext>hidden</memcontext>` }],
    }));
    // The plugin sees the thread from its first turn (a thread first seen mid-way is never uploaded).
    const rest = thread.splice(2);
    const p = await load(thread);
    p.end({ thread: { id: "T-1" }, message: "q", status: "done", messages: thread.slice(-2) }, p.ctx);
    await flush(20);
    thread.push(...rest);
    const ret = p.end({ thread: { id: "T-1" }, message: "q", status: "done", messages: thread.slice(-2) }, p.ctx);
    expect(ret).toBeUndefined();
    await flush(20);
    const body = api.ingests().at(-1)?.body;
    expect(body).toMatchObject({ sessionId: "T-1", client: "amp", project: "demo", final: false });
    const sent = body?.messages as Array<{ role: string; content: string }>;
    expect(sent).toHaveLength(25);
    expect(sent[0]).toEqual({ role: "user", content: "question 0" });
    await Promise.all(p.disposers.map((d) => d()));
    expect(api.ingests().at(-1)?.body).toMatchObject({ final: true });
  });

  it("without the thread API, a new thread can't be verified, so nothing is uploaded", async () => {
    const p = await load();
    const turn: ThreadMessage[] = [
      { role: "user", id: "a", content: [{ type: "text", text: "Use Bun for scripts" }] },
      { role: "assistant", id: "b", content: [{ type: "text", text: "Will do." }] },
    ];
    p.end({ thread: { id: "T-new" }, message: "q", status: "done", messages: turn }, p.ctx);
    await flush(20);
    expect(api.ingests()).toHaveLength(0);
  });
});
