import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryRuntime, NOT_CONNECTED_HINT } from "../src/runtime.js";
import { stripInjected } from "../src/transcript.js";
import { mockApi, type MockApi } from "./helpers/mock-api.js";

let api: MockApi;
beforeEach(() => {
  api = mockApi();
});
afterEach(() => api.restore());

const rt = () => new MemoryRuntime({ client: "test", project: "demo" });

describe("MemoryRuntime", () => {
  it("fetches the session-start block once and adds the guide", async () => {
    const r = rt();
    const a = await r.sessionStart("s1");
    const b = await r.sessionStart("s1");
    expect(a).toContain("User prefers pnpm.");
    expect(a).toContain('<memcontext-guide>');
    expect(a).toContain('current project: "demo"');
    expect(b).toBe(a);
    expect(api.contexts()).toHaveLength(1);
    expect(api.contexts()[0]?.headers.get("X-MemContext-Client")).toBe("test");
  });

  it("delivers sessionStartOnce only once until compaction", async () => {
    const r = rt();
    expect(await r.sessionStartOnce("s1")).toContain("User prefers pnpm.");
    expect(await r.sessionStartOnce("s1")).toBe("");
    await r.compacted("s1");
    expect(await r.sessionStartOnce("s1")).toContain("User prefers pnpm.");
  });

  it("recalls only new memories, skips short and slash prompts, caches identical prompts", async () => {
    const r = rt();
    await r.sessionStart("s1");
    expect(await r.recall("s1", "hi")).toBe("");
    expect(await r.recall("s1", "/compact now please")).toBe("");
    const text = await r.recall("s1", "how do we deploy the api server?");
    expect(text).toContain("<memcontext-recall>");
    expect(await r.recall("s1", "how do we deploy the api server?")).toBe("");
    expect(api.contexts()).toHaveLength(2);
  });

  it("flushes a pending debounced capture when the session ends before the delay", async () => {
    const r = rt();
    const msgs = [
      { role: "user" as const, content: "Use pnpm" },
      { role: "assistant" as const, content: "Ok" },
    ];
    r.scheduleCapture("s1", () => msgs, 60_000);
    await r.end("s1");
    const ingests = api.ingests();
    expect(ingests).toHaveLength(1);
    expect(ingests[0]?.body).toMatchObject({ sessionId: "s1", final: true });
    expect(ingests[0]?.body?.messages).toHaveLength(2);
  });

  it("ingests the full transcript, holds back unchanged sends, then finalizes", async () => {
    const r = rt();
    const msgs = [
      { role: "user" as const, content: "Use pnpm <memcontext-recall>x</memcontext-recall>" },
      { role: "assistant" as const, content: "Ok" },
    ];
    await r.capture("s1", msgs, false);
    await r.capture("s1", msgs, false);
    await r.end("s1");
    const ingests = api.ingests();
    expect(ingests).toHaveLength(2);
    expect(ingests[0]?.body).toMatchObject({ sessionId: "s1", final: false, project: "demo", client: "test" });
    expect((ingests[0]?.body?.messages as Array<{ content: string }>)[0]?.content).toBe("Use pnpm");
    expect(ingests[1]?.body).toMatchObject({ final: true });
  });

  it("saves a compaction summary as the handoff", async () => {
    const r = rt();
    await r.capture("s1", [{ role: "user", content: "start the OAuth work" }], false);
    await r.compacted("s1", "Working on the OAuth refresh flow; next step is wiring the token endpoint and adding tests for expiry.");
    const put = api.calls.find((c) => c.path === "/api/memories/handoff");
    expect(put?.method).toBe("PUT");
    expect(String(put?.body?.content)).toMatch(/^In progress \(auto-saved at compaction\):/);
  });

  it("returns a one-time hint when not connected", async () => {
    api.restore();
    api = mockApi({ status: 401 });
    delete process.env.MEMCONTEXT_API_KEY;
    const r = rt();
    expect(await r.sessionStart("s1")).toBe(NOT_CONNECTED_HINT);
    expect(await r.sessionStart("s2")).toBe("");
    expect(await r.recall("s1", "a long enough prompt here")).toBe("");
    await r.capture("s1", [{ role: "user", content: "hello there" }]);
    expect(api.calls).toHaveLength(0);
  });
});

describe("stripInjected", () => {
  it("removes every memcontext block by its own closing tag", () => {
    const text = "A <memcontext>x</memcontext> B <memcontext-guide>g</memcontext-guide> C <memcontext-recall>r</memcontext-recall> D";
    expect(stripInjected(text)).toBe("A  B  C  D");
  });
});
