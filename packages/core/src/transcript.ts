import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptMessage } from "./api.js";

/** Max characters kept per message; the server splits long messages, this only bounds payload size. */
export const MAX_MESSAGE_CHARS = 8000;
/** Messages per ingest segment. A fixed boundary keeps re-sent segments idempotent server-side. */
export const SEGMENT_SIZE = 800;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const isObj = (v: Json | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json | undefined): string | undefined => (typeof v === "string" ? v : undefined);

/** Wrapper text harnesses inject into the user turn; it is not something the user said. */
const SYNTHETIC_USER = [
  /^\s*<(environment_context|user_instructions|system-reminder|command-name|command-message|local-command-stdout|memcontext|ide_selection|ide_opened_file)\b/i,
  /^\s*# AGENTS\.md instructions/i,
  /^\s*Caveat: The messages below were generated/i,
  /^\s*\[Request interrupted/i,
  /^\s*# Context from my IDE setup/i,
];

const isSynthetic = (text: string) => SYNTHETIC_USER.some((re) => re.test(text));

/** Antigravity wraps the user's words: keep the request, drop metadata blocks. */
function unwrapAntigravity(text: string): string {
  const req = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (req ? req[1] ?? "" : text).replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "").trim();
}

const TEXT_TYPES = new Set(["text", "input_text", "output_text"]);

/** Text of a message; synthetic wrapper parts (system reminders, IDE context) are dropped part by part. */
function textOf(content: Json | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        if (!isSynthetic(part)) parts.push(part);
      } else if (isObj(part)) {
        const type = str(part.type);
        if (type && !TEXT_TYPES.has(type)) continue; // tool_use, tool_result, thinking, images…
        const text = str(part.text) ?? str(part.content);
        if (text && !isSynthetic(text)) parts.push(text);
      }
    }
    return parts.join("\n");
  }
  if (isObj(content)) return str(content.text) ?? textOf(content.parts) ?? "";
  return "";
}

function roleOf(raw: string | undefined): "user" | "assistant" | null {
  if (!raw) return null;
  const r = raw.toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "model" || r === "gemini" || r === "agent" || r === "ai") return "assistant";
  return null;
}

/** Extract one chat message from a transcript record of any supported harness. */
export function messageFromRecord(record: Json): TranscriptMessage | null {
  if (!isObj(record)) return null;
  // Claude Code: sidechains are subagents; meta rows are injected notices.
  if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return null;

  const at = str(record.timestamp) ?? str(record.created_at) ?? str(record.createdAt) ?? undefined;
  let role: "user" | "assistant" | null = null;
  let content: Json | undefined;

  const payload = record.payload;
  const message = record.message;
  if (isObj(payload) && str(payload.type) === "message") {
    // Codex rollout: {type:"response_item", payload:{type:"message", role, content:[{type:"input_text"}]}}
    role = roleOf(str(payload.role));
    content = payload.content;
  } else if (isObj(message) && (str(message.role) || str(record.type))) {
    // Claude Code / Factory / Cursor: {type:"user", message:{role, content}}
    const t = str(record.type);
    if (t && t !== "user" && t !== "assistant" && t !== "message") return null;
    role = roleOf(str(message.role) ?? t);
    content = message.content;
  } else if (str(record.role)) {
    // Cursor agent transcripts: {role, message:{content:[…]}}; others: {role, content}
    role = roleOf(str(record.role));
    content = record.content ?? (isObj(message) ? message.content : undefined) ?? record.text ?? record.parts;
  } else if (str(record.type)) {
    const t = str(record.type) ?? "";
    if (/^USER_INPUT$/i.test(t)) {
      // Antigravity transcript.jsonl: {type:"USER_INPUT", content:"<USER_REQUEST>…"}
      role = "user";
      content = unwrapAntigravity(str(record.content) ?? "");
    } else if (/^(PLANNER_RESPONSE|MODEL_RESPONSE|AGENT_RESPONSE|ASSISTANT_RESPONSE|RESPONSE)$/i.test(t)) {
      role = "assistant";
      content = record.content ?? record.text ?? record.response;
    } else {
      // Gemini CLI chat files: {type:"user"|"gemini", content}
      role = roleOf(t);
      content = record.content ?? record.text ?? record.parts;
    }
  }
  if (!role) return null;
  const text = textOf(content).trim();
  if (!text) return null;
  if (role === "user" && isSynthetic(text)) return null;
  return { role, content: clip(stripInjected(text)), ...(at ? { at } : {}) };
}

/** Remove MemContext blocks we injected ourselves so they are never re-ingested. */
export function stripInjected(text: string): string {
  // Matches <memcontext>, <memcontext-guide>, <memcontext-recall>… each closed by its own tag.
  return text
    .replace(/<(memcontext(?:-[a-z]+)*)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<private>[\s\S]*?<\/private>/gi, "[private]")
    .trim();
}

const MAX_QUERY_CHARS = 1000;
// Bounds the work done on huge pastes before any cleanup (head and tail are kept).
const MAX_FOCUS_INPUT = 20_000;
const FENCE = /^\s*```/;
const STACK_FRAME_START = /^\s*at\s/;
const STACK_FRAME_END = /:\d+(?::\d+)?\)?\s*$/;
const ATTACHMENT_LINE = /^\s*Attached (?:file|image):/i;

/**
 * Turns a raw prompt into a search query: drops our injected blocks, attachment notices, pasted stack frames and
 * code (keeping each closed block's first line, usually the error), then keeps the start and the end (where the
 * actual question usually is) when it is still longer than the API's 1,000 characters. Linear-time: one pass
 * over lines with anchored checks.
 */
export function focusQuery(prompt: string): string {
  const raw = prompt.length > MAX_FOCUS_INPUT ? `${prompt.slice(0, MAX_FOCUS_INPUT / 2)}\n${prompt.slice(-MAX_FOCUS_INPUT / 2)}` : prompt;
  const lines = stripInjected(raw).replace(/\[Attached (?:image|file)[^\]\n]*\]/gi, " ").split("\n");
  const kept: string[] = [];
  let fence: string[] | null = null;
  for (const line of lines) {
    if (FENCE.test(line)) {
      if (fence) {
        if (fence[0]) kept.push(fence[0]);
        fence = null;
      } else fence = [];
      continue;
    }
    if (fence) {
      if (fence.length === 0) fence.push(line.trim());
      else fence.push(line);
      continue;
    }
    if (ATTACHMENT_LINE.test(line) || (STACK_FRAME_START.test(line) && STACK_FRAME_END.test(line))) continue;
    kept.push(line);
  }
  // An unclosed fence is probably not code: keep its lines (minus stack frames).
  if (fence) kept.push(...fence.filter((line) => !(STACK_FRAME_START.test(line) && STACK_FRAME_END.test(line))));
  const text = kept
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  if (text.length <= MAX_QUERY_CHARS) return text;
  // Too long: keep the start and the end, plus any questions or numbered/bulleted asks from the middle.
  const head = text.slice(0, 450).trim();
  const tail = text.slice(-300).trim();
  const asks = text
    .slice(450, -300)
    .split("\n")
    .filter((line) => /\?\s*$/.test(line) || /^(?:\d+[.)]|[-*•])\s+\S/.test(line))
    .join(" ")
    .slice(0, MAX_QUERY_CHARS - head.length - tail.length - 8)
    .trim();
  return [head, asks, tail].filter(Boolean).join(" … ").slice(0, MAX_QUERY_CHARS);
}

const FILLER_WORDS =
  /^(?:(?:ok(?:ay)?|k|yes|yep|yeah|yup|sure|no|nope|continue|go(?: ahead| on)?|proceed|do it|do that|ship it|thanks?|thank you|ty|lgtm|looks good|sounds good|perfect|great|nice|cool|next|please|pls|now|again|retry|try again|haan|ha|theek hai|thik hai|chalo|kar do|karo)[\s,.!?]*)+$/i;

/** Acknowledgements like "ok", "yes do it", "continue please": nothing to search for, so recall is skipped. */
export function isFillerPrompt(prompt: string): boolean {
  return FILLER_WORDS.test(prompt.trim());
}

/** Chat messages from in-memory records of any supported shape (plugin APIs hand these over directly). */
export function messagesFromRecords(records: readonly unknown[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const record of records) {
    const m = messageFromRecord(record as Json);
    if (!m || !m.content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role && prev.content === m.content) continue;
    out.push(m);
  }
  return out;
}

const clip = (text: string) => (text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text);

/** Parse a JSONL or JSON transcript file into chat messages, oldest first. */
export function readTranscript(path: string): TranscriptMessage[] {
  try {
    if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
    if (statSync(path).size > MAX_FILE_BYTES) return [];
    const raw = readFileSync(path, "utf8");
    return parseTranscript(raw);
  } catch {
    return [];
  }
}

export function parseTranscript(raw: string): TranscriptMessage[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const records: Json[] = [];
  if (trimmed.startsWith("[") || (trimmed.startsWith("{") && !trimmed.includes("\n{"))) {
    try {
      const doc = JSON.parse(trimmed) as Json;
      if (Array.isArray(doc)) records.push(...doc);
      else if (isObj(doc) && Array.isArray(doc.messages)) records.push(...doc.messages);
      else if (isObj(doc) && Array.isArray(doc.history)) records.push(...doc.history);
      else records.push(doc);
    } catch {
      // Fall through to JSONL.
    }
  }
  if (!records.length) {
    for (const line of trimmed.split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as Json);
      } catch {
        // Partially written last line.
      }
    }
  }
  const out: TranscriptMessage[] = [];
  for (const record of records) {
    const m = messageFromRecord(record);
    if (!m) continue;
    const prev = out[out.length - 1];
    // Codex writes the same turn as both an event and a response item; drop exact repeats.
    if (prev && prev.role === m.role && prev.content === m.content) continue;
    out.push(m);
  }
  return out;
}

/** The segment to send: a fixed window so earlier segments stay byte-identical (idempotent ingest). */
export function currentSegment(messages: TranscriptMessage[]): { index: number; messages: TranscriptMessage[] } {
  if (!messages.length) return { index: 0, messages: [] };
  const index = Math.floor((messages.length - 1) / SEGMENT_SIZE);
  return { index, messages: messages.slice(index * SEGMENT_SIZE, (index + 1) * SEGMENT_SIZE) };
}

/** Byte budget per segment, under the API's 2 MB body limit with room for JSON overhead. */
export const MAX_SEGMENT_BYTES = 1_500_000;

/**
 * Deterministic segment boundaries: a new segment starts after SEGMENT_SIZE messages or
 * MAX_SEGMENT_BYTES. Boundaries depend only on earlier messages, so a growing transcript
 * never changes earlier segments (their chunk hashes stay identical server-side).
 */
export function segmentBounds(messages: TranscriptMessage[]): Array<[number, number]> {
  const bounds: Array<[number, number]> = [];
  let start = 0;
  let bytes = 0;
  messages.forEach((m, i) => {
    // Exact serialized size (escaping can double it), plus a margin for the request envelope.
    const size = Buffer.byteLength(JSON.stringify(m), "utf8") + 2;
    if (i > start && (i - start >= SEGMENT_SIZE || bytes + size > MAX_SEGMENT_BYTES)) {
      bounds.push([start, i]);
      start = i;
      bytes = 0;
    }
    bytes += size;
  });
  if (messages.length) bounds.push([start, messages.length]);
  return bounds;
}

export function segmentSessionId(sessionId: string, index: number): string {
  return index === 0 ? sessionId : `${sessionId}#${index + 1}`;
}
