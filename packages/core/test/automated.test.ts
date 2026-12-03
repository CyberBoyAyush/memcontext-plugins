import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAutomatedTranscript, isHelperPrompt, rolloutOrigin } from "../src/automated.js";
import { flush, mockApi } from "./helpers/mock-api.js";

describe("automated session detection", () => {
  it("recognizes every T3 Code generator prompt, only at the start of the message", () => {
    for (const p of [
      "Generate a title that will help the user recognize this T3 Code thread weeks later.",
      "Regenerate the title for an existing T3 Code thread so the user can recognize it weeks later.",
      "You generate concise git branch names.\nReturn a JSON object with key: branch.",
      "You write concise git commit messages.",
      "You write source control change request content.",
      "You prepare a guided tour of change request #12.",
    ]) {
      expect(isHelperPrompt(p), p).toBe(true);
    }
    expect(isHelperPrompt('"Generate a title that will help the user recognize this T3 Code thread weeks later."')).toBe(true);
    expect(isHelperPrompt("  You write concise git commit messages.")).toBe(true);
    expect(isHelperPrompt("Why does T3 say 'Generate a title that will help the user recognize this T3 Code thread'?")).toBe(false);
    expect(isHelperPrompt("Help me write concise git commit messages for this repo")).toBe(false);
  });

  it("only a known template as the first user message makes a transcript automated", () => {
    expect(isAutomatedTranscript([{ role: "user", content: "You write concise git commit messages.\nDiff: ..." }])).toBe(true);
    expect(isAutomatedTranscript([{ role: "user", content: "Classify this ticket. Return JSON with keys label and confidence." }])).toBe(false);
    expect(isAutomatedTranscript([{ role: "user", content: "We use pnpm" }, { role: "assistant", content: "ok" }, { role: "user", content: "You write concise git commit messages." }])).toBe(false);
    // Pasting a template and continuing is a conversation.
    expect(isAutomatedTranscript([{ role: "user", content: '"You write concise git commit messages." tighten this?' }, { role: "assistant", content: "ok" }, { role: "user", content: "Use that." }])).toBe(false);
  });

  it("reads Codex rollout headers: sub-agent, internal, user, or unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-rollout-"));
    const write = (name: string, payload: Record<string, unknown>) => {
      const p = join(dir, name);
      writeFileSync(p, `${JSON.stringify({ type: "session_meta", payload })}\n{"type":"response_item"}\n`);
      return p;
    };
    expect(rolloutOrigin(write("a.jsonl", { source: { subagent: "review" } }))).toBe("subagent");
    expect(rolloutOrigin(write("b.jsonl", { source: "cli", thread_source: "subagent" }))).toBe("subagent");
    expect(rolloutOrigin(write("d.jsonl", { source: { internal: "memory_consolidation" } }))).toBe("subagent");
    expect(rolloutOrigin(write("e.jsonl", { source: "cli" }))).toBe("user");
    expect(rolloutOrigin(write("f.jsonl", { source: "exec" }))).toBe("user");
    expect(rolloutOrigin(write("h.jsonl", {}))).toBe("unknown");
    expect(rolloutOrigin(write("i.jsonl", { source: "unknown" }))).toBe("unknown");
    expect(rolloutOrigin(write("j.jsonl", { source: { unknown: true } }))).toBe("unknown");
    expect(rolloutOrigin(write("k.jsonl", { source: { custom: "t3" } }))).toBe("user");
    expect(rolloutOrigin(write("l.jsonl", { source: "vscode" }))).toBe("user");
    expect(rolloutOrigin(write("m.jsonl", { source: " cli " }))).toBe("unknown");
    expect(rolloutOrigin(write("n.jsonl", { source: { CUSTOM: true } }))).toBe("unknown");
    expect(rolloutOrigin(write("o.jsonl", { source: { internal_notes: true } }))).toBe("unknown");
    expect(rolloutOrigin(write("p.jsonl", { source: "cli", thread_source: "guardian_review" }))).toBe("subagent");
    expect(rolloutOrigin(write("g.jsonl", { source: "cli", instructions: "x".repeat(300_000) }))).toBe("user");
    const partial = join(dir, "partial.jsonl");
    writeFileSync(partial, '{"type":"session_meta","payload":{"source":"cli"');
    expect(rolloutOrigin(partial)).toBe("unknown");
    expect(rolloutOrigin(join(dir, "missing.jsonl"))).toBe("unknown");
    expect(rolloutOrigin(undefined)).toBe("unknown");
  });
});

describe("in-process runtime with a generator session", () => {
  it("shows no memory and uploads nothing", async () => {
    const api = mockApi();
    try {
      const { MemoryRuntime } = await import("../src/runtime.js");
      const cwd = mkdtempSync(join(tmpdir(), "mc-auto-"));
      const rt = new MemoryRuntime({ client: "amp", cwd, project: "demo" });
      const prompt = "Generate a title that will help the user recognize this T3 Code thread weeks later.\nUser message: fix login";
      expect(await rt.recall("auto-1", prompt)).toBe("");
      expect(await rt.sessionStart("auto-1")).toBe("");
      await rt.capture("auto-1", [{ role: "user", content: prompt }, { role: "assistant", content: '{"title":"x"}' }], true);
      // A generator whose prompt this runtime never saw is caught from the transcript.
      await rt.capture("auto-2", [{ role: "user", content: "You write concise git commit messages.\nDiff: x" }, { role: "assistant", content: "fix: x" }], true);
      await flush(10);
      expect(api.contexts()).toHaveLength(0);
      expect(api.ingests()).toHaveLength(0);
      // After a restart, a session whose next prompt is a pasted template is still the user's conversation.
      const rt2 = new MemoryRuntime({ client: "amp", cwd, project: "demo" });
      rt2.notePrompt("conv-1", '"You write concise git commit messages." can you shorten this?');
      await rt2.capture("conv-1", [
        { role: "user", content: "We deploy with Fly.io" },
        { role: "assistant", content: "ok" },
        { role: "user", content: '"You write concise git commit messages." can you shorten this?' },
        { role: "assistant", content: "Sure." },
      ], true);
      await flush(10);
      expect(api.ingests().map((c) => c.body?.sessionId)).toEqual(["conv-1"]);
    } finally {
      api.restore();
    }
  });
});
