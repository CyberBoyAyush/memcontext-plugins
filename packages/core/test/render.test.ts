import { describe, expect, it } from "vitest";
import { memoryIds, renderRecall, sessionGuide } from "../src/render.js";
import { focusQuery, isFillerPrompt } from "../src/transcript.js";

const mem = (id: string, content: string, project?: string) => ({ id, content, ...(project ? { project } : {}) });

describe("renderRecall", () => {
  it("emits at most 3 fresh items, most relevant first, and reports only what it rendered", () => {
    const ctx = { text: "", memories: [mem("a", "Shop deploys with fly deploy"), mem("b", "Shop uses Vitest"), mem("c", "Shop uses Drizzle"), mem("d", "Shop logs to Better Stack")], preferences: [mem("p", "User prefers pnpm")] };
    const r = renderRecall(ctx, new Set(["b"]), { project: "shop" });
    expect(r.ids).toEqual(["a", "c", "d"]);
    expect(r.text).toContain("- Shop deploys with fly deploy\n");
    expect(r.text).not.toContain("Vitest");
  });

  it("never injects unranked preferences at prompt time", () => {
    const ctx = { text: "", memories: [], preferences: [mem("p", "User prefers pnpm"), mem("q", "User likes short answers")] };
    expect(renderRecall(ctx, new Set())).toEqual({ text: "", ids: [] });
  });

  it("keeps items that don't fit the token budget eligible for later turns", () => {
    const long = "x".repeat(2000);
    const ctx = { text: "", memories: [mem("big", long), mem("small", "Shop uses Vitest")] };
    const r = renderRecall(ctx, new Set(), { maxTokens: 120 });
    expect(r.ids).toEqual(["small"]);
    expect(r.text.length).toBeLessThan(120 * 4);
  });

  it("returns nothing when everything was shown, labels other projects, and clips long handoffs", () => {
    expect(renderRecall({ text: "", memories: [mem("a", "x fact here")] }, new Set(["a"]))).toEqual({ text: "", ids: [] });
    const r = renderRecall({ text: "", handoff: { id: "h", content: `In progress: ${"y".repeat(2000)}` }, memories: [mem("o", "Billing uses Stripe", "billing")] }, new Set(), { project: "shop", maxTokens: 400 });
    expect(r.ids).toEqual(["h", "o"]);
    expect(r.text).toContain("(project billing)");
    expect(r.text.length).toBeLessThan(1000);
  });
});

describe("memoryIds", () => {
  it("uses the server's list of rendered ids when present, else every returned id", () => {
    const ctx = { text: "", handoff: { id: "h", content: "x" }, preferences: [mem("p", "y")], memories: [mem("m", "z")] };
    expect(memoryIds({ ...ctx, included: ["h", "p"] })).toEqual(["h", "p"]);
    expect(memoryIds(ctx)).toEqual(["h", "p", "m"]);
  });
});

describe("focusQuery", () => {
  it("drops attachments, logs and injected blocks, keeping the question at the end", () => {
    const prompt = [
      "<memcontext-recall>old memory</memcontext-recall>",
      'Why does the worker crash on startup? [Attached image "image.png" is saved at: /Users/a/x.png]',
      "```",
      "TypeError: cannot read properties of undefined (reading 'id')",
      ...Array.from({ length: 80 }, (_, i) => `    at fn${i} (/app/src/worker${i}.js:12:5)`),
      "```",
      "  at handler (/app/src/index.js:3:1)",
      "x".repeat(1500),
      "Which env var controls the retry limit?",
    ].join("\n");
    const q = focusQuery(prompt);
    expect(q.length).toBeLessThanOrEqual(1000);
    expect(q).toContain("Why does the worker crash on startup?");
    expect(q).toContain("TypeError: cannot read properties of undefined");
    expect(q).toContain("Which env var controls the retry limit?");
    expect(q).not.toMatch(/image\.png|old memory|worker12\.js|index\.js:3/);
  });

  it("stays fast on huge or pathological input and keeps unclosed fences", () => {
    const t0 = performance.now();
    const q = focusQuery(`at ${"a".repeat(200_000)} (${"/x".repeat(50_000)}\nWhat broke?`);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(q).toContain("What broke?");
    expect(focusQuery("Why?\n```\nfirst line\nsecond line")).toBe("Why?\nfirst line\nsecond line");
  });

  it("keeps questions and numbered asks from the middle of a long prompt", () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `log line ${i} with some ordinary text in it`).join("\n");
    const q = focusQuery(`Context first.\n${filler(15)}\n1. Which queue library do we use for jobs?\n${filler(15)}\nWhere is the registry?\n${filler(15)}\nThanks.`);
    expect(q.length).toBeLessThanOrEqual(1000);
    expect(q).toContain("1. Which queue library do we use for jobs?");
    expect(q).toContain("Where is the registry?");
    expect(q).toContain("Context first.");
  });

  it("leaves a short prompt unchanged", () => {
    expect(focusQuery("Which package manager does this repo use?")).toBe("Which package manager does this repo use?");
  });
});

describe("isFillerPrompt", () => {
  it("skips pure acknowledgements only", () => {
    for (const p of ["ok", "yes do it", "Continue please.", "go ahead!", "sounds good, thanks", "haan kar do"]) expect(isFillerPrompt(p), p).toBe(true);
    for (const p of ["continue with the auth refactor", "yes, but use pnpm", "ok why does the build fail?", "do it for the dashboard too"]) expect(isFillerPrompt(p), p).toBe(false);
  });
});

describe("sessionGuide", () => {
  it("asks to use shown memory first and search only when something is missing", () => {
    const g = sessionGuide("shop");
    expect(g).toContain('current project: "shop"');
    expect(g).toMatch(/Use the memory already shown first/);
    expect(g.length).toBeLessThan(1300);
  });
});
