import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import plugin from "../src/index.js";
import { applySetup } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { readCompactionSummary, transcriptFromOpenClaw } from "../src/transcript.js";
import type { CommandDefinition, HookMap, OpenClawPluginApi, ToolDefinition } from "../src/types.js";
import { mockApi, type MockApi } from "../../../packages/core/test/helpers/mock-api.js";

let api: MockApi;
beforeEach(() => {
  api = mockApi();
});
afterEach(() => api.restore());

function fakeApi(pluginConfig: Record<string, unknown> = { projectStrategy: "config", project: "demo" }) {
  const hooks: Partial<HookMap> = {};
  const tools = new Map<string, ToolDefinition<Record<string, unknown>>>();
  const commands = new Map<string, CommandDefinition>();
  const logs: string[] = [];
  const host: OpenClawPluginApi = {
    pluginConfig,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    on: (name, handler) => {
      (hooks as Record<string, unknown>)[name] = handler;
    },
    registerTool: (entry) => {
      const tool = typeof entry === "function" ? entry({ sessionKey: "agent:main:main", memoryAudience: { kind: "owner-private", agentId: "main" } }) : entry;
      if (tool) tools.set(tool.name, tool as unknown as ToolDefinition<Record<string, unknown>>);
    },
    registerCommand: (c) => void commands.set(c.name, c),
    registerCli: () => undefined,
  };
  plugin.register(host);
  return { hooks, tools, commands, logs };
}

const ctx = { sessionKey: "agent:main:s1", workspaceDir: "/tmp/not-a-repo", trigger: "user" };

describe("openclaw-memcontext", () => {
  it("exposes the native plugin entry", () => {
    expect(plugin.id).toBe("openclaw-memcontext");
    expect(plugin.kind).toBe("memory");
    expect(typeof plugin.register).toBe("function");
  });

  it("prepends the session block on the first turn and only recall afterwards", async () => {
    const f = fakeApi();
    const first = await f.hooks.before_prompt_build?.({ prompt: "history...", currentUserMessage: "how do we deploy the api server?", messages: [] }, ctx);
    expect(first?.prependContext).toContain("User prefers pnpm.");
    expect(first?.prependContext).toContain("memcontext_store");
    expect(first?.prependContext).toContain("<memcontext-recall>");
    const recallCall = api.contexts().find((c) => c.query.get("query"));
    expect(recallCall?.query.get("query")).toBe("how do we deploy the api server?");
    expect(recallCall?.query.get("project")).toBe("demo");
    const second = await f.hooks.before_prompt_build?.({ prompt: "and what about the worker queue setup?", messages: [] }, ctx);
    expect(second?.prependContext).not.toContain("<memcontext-guide>");
    expect(second?.prependContext).toContain("<memcontext-recall>");
  });

  it("keeps personal memory out of group and other-person chats", async () => {
    const f = fakeApi();
    const group = { ...ctx, sessionKey: "agent:main:telegram:group:42" };
    expect(await f.hooks.before_prompt_build?.({ prompt: "how do we deploy the api server?", messages: [] }, group)).toBeUndefined();
    await f.hooks.agent_end?.({ messages: [{ role: "user", content: "group chat line" }], success: true }, group);
    // A non-owner DM routed into the main session (host says "conversation" audience) is not private either.
    const stranger = { ...ctx, sessionKey: "agent:main:main", channel: "telegram", senderId: "u2", memoryAudience: { kind: "conversation" as const, agentId: "main", sessionKey: "agent:main:main", sessionId: "s" } };
    expect(await f.hooks.before_prompt_build?.({ prompt: "how do we deploy the api server?", messages: [] }, stranger)).toBeUndefined();
    expect(api.contexts()).toHaveLength(0);
    expect(api.ingests()).toHaveLength(0);    // The owner's own DM (host-minted owner-private audience) works.
    const owner = { ...stranger, sessionId: "owner-dm", memoryAudience: { kind: "owner-private" as const, agentId: "main" } };
    expect((await f.hooks.before_prompt_build?.({ prompt: "how do we deploy the api server?", messages: [] }, owner))?.prependContext).toContain("pnpm");
  });

  it("skips non-user triggers and respects autoRecall=false", async () => {
    const f = fakeApi();
    expect(await f.hooks.before_prompt_build?.({ prompt: "heartbeat check in progress", messages: [] }, { ...ctx, trigger: "heartbeat" })).toBeUndefined();
    const off = fakeApi({ autoRecall: false, projectStrategy: "none" });
    expect(await off.hooks.before_prompt_build?.({ prompt: "how do we deploy the api server?", messages: [] }, ctx)).toBeUndefined();
    expect(api.contexts()).toHaveLength(0);
  });

  it("ingests the transcript at agent_end and finalizes at reset", async () => {
    const f = fakeApi();
    const messages = [
      { role: "user", content: "Conversation info (untrusted metadata):\n```json\n{\"chat\":1}\n```\nUse Postgres for billing", timestamp: 1_700_000_000_000 },
      { role: "assistant", content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "Noted, Postgres it is." }] },
      { role: "toolResult", content: "ignored" },
    ];
    await f.hooks.agent_end?.({ messages, success: true }, ctx);
    const body = api.ingests()[0]?.body;
    expect(body).toMatchObject({ sessionId: "agent:main:s1", final: false, project: "demo", client: "openclaw" });
    expect(body?.messages).toEqual([
      { role: "user", content: "Use Postgres for billing", at: new Date(1_700_000_000_000).toISOString() },
      { role: "assistant", content: "Noted, Postgres it is." },
    ]);
    await f.hooks.before_reset?.({ messages }, ctx);
    expect(api.ingests().at(-1)?.body).toMatchObject({ final: true });
  });

  it("saves the compaction summary from the session file as the handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      [JSON.stringify({ type: "message", role: "user" }), JSON.stringify({ type: "compaction", summary: "Billing service migration to Postgres: schema done, next is the import job and its retries." })].join("\n"),
    );
    try {
      expect(readCompactionSummary(file)).toContain("Billing service");
      const f = fakeApi();
      await f.hooks.agent_end?.({ messages: [{ role: "user", content: "migrate billing" }], success: true }, ctx);
      await f.hooks.after_compaction?.({ messageCount: 10, compactedCount: 6, sessionFile: file }, ctx);
      const handoff = api.calls.find((c) => c.path === "/api/memories/handoff");
      expect(String(handoff?.body?.content)).toContain("Billing service migration");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the memcontext_search / memcontext_store tools and /remember /recall commands", async () => {
    const f = fakeApi();
    // The first prompt claims the conversation's owner; tools then act as that account.
    await f.hooks.before_prompt_build?.({ prompt: "hello there, first turn", messages: [] }, { ...ctx, sessionKey: "agent:main:main" });
    const search = await f.tools.get("memcontext_search")?.execute("t1", { query: "billing db" });
    expect(search?.content[0]?.text).toContain("Search hit");
    const blocked = await f.tools.get("memcontext_store")?.execute("t2", { content: "my api key is mc_abcdefghijklmnop" });
    expect(blocked?.content[0]?.text).toMatch(/Refusing/);
    // Non-owners (or unknown owner status) can't use the commands.
    expect((await f.commands.get("recall")?.handler({ args: "billing" }))?.text).toMatch(/owner only/);
    const saved = await f.commands.get("remember")?.handler({ args: "We decided to use Postgres for billing", senderIsOwner: true });
    expect(saved?.text).toMatch(/^Remembered/);
    const posts = () => api.calls.filter((c) => c.method === "POST" && c.path === "/api/memories");
    // The user's own /remember is never gated (source "api").
    expect(posts()[0]?.body).toMatchObject({ category: "decision", project: "demo", client: "openclaw", source: "api" });
    // The agent's own save goes through the quality gate (source "mcp"), unless the user asked for it.
    await f.tools.get("memcontext_store")?.execute("t3", { content: "Billing uses Postgres with Drizzle" });
    expect(posts()[1]?.body).toMatchObject({ source: "mcp" });
    await f.tools.get("memcontext_store")?.execute("t4", { content: "Ayush's dog is named Bruno", userRequested: true });
    expect(posts()[2]?.body).toMatchObject({ source: "api" });
  });

  it("tools act only as the conversation's MemContext owner", async () => {
    const { claimOwner } = await import("@memcontext/plugin-core");
    claimOwner("openclaw", "agent:main:main", "someone-else");
    const f = fakeApi();
    const res = await f.tools.get("memcontext_search")?.execute("t1", { query: "billing db" });
    expect(res?.content[0]?.text).toMatch(/refused/);
    expect(api.calls.filter((c) => c.path === "/api/memories/search")).toHaveLength(0);
  });

  it("uses an explicit apiKey from config over core auth", async () => {
    const f = fakeApi({ apiKey: "mc_from_config", projectStrategy: "none" });
    await f.hooks.before_prompt_build?.({ prompt: "hello there, first turn", messages: [] }, { ...ctx, sessionKey: "agent:main:main" });
    api.calls.length = 0;
    await f.tools.get("memcontext_search")?.execute("t1", { query: "x" });
    expect(api.calls[0]?.headers.get("X-API-Key")).toBe("mc_from_config");
  });
});

describe("config + setup", () => {
  it("defaults capture on and core auth when apiKey is unset", () => {
    const c = parseConfig({});
    expect(c).toMatchObject({ apiKey: undefined, autoRecall: true, autoCapture: true, projectStrategy: "workspace" });
  });

  it("enables the entry, grants conversation access and takes the memory slot", () => {
    const next = applySetup({ plugins: { slots: { memory: "other" } } }, "${MEMCONTEXT_OPENCLAW_API_KEY}");
    expect(next).toMatchObject({
      plugins: {
        slots: { memory: "openclaw-memcontext" },
        entries: { "openclaw-memcontext": { enabled: true, hooks: { allowConversationAccess: true }, config: { apiKey: "${MEMCONTEXT_OPENCLAW_API_KEY}" } } },
      },
    });
  });

  it("drops non-chat roles from transcripts", () => {
    expect(transcriptFromOpenClaw([{ role: "system", content: "x" }, { role: "user", content: [{ type: "text", text: "hi there" }] }])).toEqual([{ role: "user", content: "hi there" }]);
  });
});
