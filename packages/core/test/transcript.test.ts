import { describe, expect, it } from "vitest";
import { currentSegment, parseTranscript, SEGMENT_SIZE, segmentSessionId, stripInjected } from "../src/transcript.js";

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n");

describe("parseTranscript", () => {
  it("reads Claude Code JSONL and skips tool results, thinking, sidechains and meta rows", () => {
    const raw = jsonl([
      { type: "custom-title", customTitle: "x" },
      { type: "user", message: { role: "user", content: "Use pnpm in this repo" }, timestamp: "2026-11-01T10:00:00Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Got it, pnpm." }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
      { type: "user", isSidechain: true, message: { role: "user", content: "subagent prompt" } },
      { type: "user", isMeta: true, message: { role: "user", content: "meta" } },
      { type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } },
      { type: "api-request-blob", message: { content: [{ type: "text", text: "raw request" }] } },
    ]);
    expect(parseTranscript(raw)).toEqual([
      { role: "user", content: "Use pnpm in this repo", at: "2026-11-01T10:00:00Z" },
      { role: "assistant", content: "Got it, pnpm." },
    ]);
  });

  it("reads Codex rollout files and drops environment wrappers and duplicate event rows", () => {
    const raw = jsonl([
      { type: "session_meta", payload: { id: "x" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a login page" }] } },
      { type: "response_item", payload: { type: "reasoning", summary: [] } },
      { type: "response_item", payload: { type: "function_call", name: "shell" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } },
    ]);
    expect(parseTranscript(raw).map((m) => [m.role, m.content])).toEqual([
      ["user", "Add a login page"],
      ["assistant", "Done."],
    ]);
  });

  it("reads Gemini CLI chat JSON documents", () => {
    const raw = JSON.stringify({ sessionId: "g", messages: [{ type: "user", content: "hi there" }, { type: "gemini", content: [{ text: "hello" }] }, { type: "info", content: "x" }] });
    expect(parseTranscript(raw)).toEqual([
      { role: "user", content: "hi there" },
      { role: "assistant", content: "hello" },
    ]);
  });

  it("reads generic role/content records (Cursor, Factory, Copilot)", () => {
    const raw = jsonl([{ role: "user", message: { content: [{ type: "text", text: "q" }] } }, { role: "assistant", content: "a" }]);
    expect(parseTranscript(raw).map((m) => m.content)).toEqual(["q", "a"]);
  });

  it("removes MemContext blocks it injected and redacts <private> spans", () => {
    expect(stripInjected("hi <memcontext>\nold\n</memcontext> there <private>secret</private>")).toBe("hi  there [private]");
    const raw = jsonl([{ role: "user", content: "<memcontext>x</memcontext>" }]);
    expect(parseTranscript(raw)).toEqual([]);
  });

  it("keeps the user's words when a message starts with an injected wrapper part", () => {
    const raw = jsonl([{ type: "user", message: { role: "user", content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>" }, { type: "text", text: "Fix the login bug" }] } }]);
    expect(parseTranscript(raw)).toEqual([{ role: "user", content: "Fix the login bug" }]);
  });

  it("reads Antigravity transcript rows", () => {
    const raw = jsonl([
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Add dark mode</USER_REQUEST><ADDITIONAL_METADATA>cursor at x</ADDITIONAL_METADATA>" },
      { type: "PLANNER_RESPONSE", content: "Added a theme toggle." },
    ]);
    expect(parseTranscript(raw)).toEqual([
      { role: "user", content: "Add dark mode" },
      { role: "assistant", content: "Added a theme toggle." },
    ]);
  });

  it("tolerates a partially written last line and empty input", () => {
    expect(parseTranscript("")).toEqual([]);
    expect(parseTranscript(`${JSON.stringify({ role: "user", content: "ok" })}\n{"role":"assis`)).toHaveLength(1);
  });
});

describe("segments", () => {
  it("keeps fixed windows so earlier segments never change", () => {
    const msgs = Array.from({ length: SEGMENT_SIZE + 5 }, (_, i) => ({ role: "user" as const, content: `m${i}` }));
    const seg = currentSegment(msgs);
    expect(seg.index).toBe(1);
    expect(seg.messages).toHaveLength(5);
    expect(currentSegment(msgs.slice(0, SEGMENT_SIZE)).index).toBe(0);
    expect(segmentSessionId("abc", 0)).toBe("abc");
    expect(segmentSessionId("abc", 1)).toBe("abc#2");
  });
});
