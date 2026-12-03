import { closeSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptMessage } from "./api.js";

/**
 * Prompts other apps send to an agent to generate one artifact (T3 Code thread titles, branch names, commit
 * messages, PR text, review guides). Not something the user said: such sessions get no memory and are never
 * captured, in every harness (the same app can run them through Claude Code, Codex, OpenCode…). Only exact
 * templates at the very start of a session's first message count; anything ambiguous is left to the server's
 * strict extractor.
 */
const HELPER_PROMPTS = [
  /^[\s"'`]*Generate a title that will help the user recognize this T3 Code thread/i,
  /^[\s"'`]*Regenerate the title for an existing T3 Code thread/i,
  /^[\s"'`]*You generate concise git branch names/i,
  /^[\s"'`]*You write concise git commit messages/i,
  /^[\s"'`]*You write source control change request content/i,
  /^[\s"'`]*You prepare a guided tour of change request/i,
];

/** True for a generator prompt from another app (see HELPER_PROMPTS); it must start the message. */
export function isHelperPrompt(text: string | undefined): boolean {
  if (!text) return false;
  const head = text.slice(0, 300);
  return HELPER_PROMPTS.some((re) => re.test(head));
}

/**
 * A generator session: exactly one user message, starting with a known template. Generators send one request
 * and never continue, so a user who pastes a template and keeps talking is never affected (also after a restart
 * or a compaction, since the whole transcript decides, not a flag).
 */
export function isAutomatedTranscript(messages: readonly TranscriptMessage[]): boolean {
  const users = messages.filter((m) => m.role === "user");
  return users.length === 1 && isHelperPrompt(users[0]?.content);
}

export type RolloutOrigin = "user" | "subagent" | "unknown";

/** Codex SessionSource values for threads a person started. */
const USER_SOURCES = new Set(["cli", "vscode", "exec", "mcp", "app_server", "appServer"]);
/** Codex SessionSource variants (string or object key) for threads Codex started itself. */
const AUTOMATED_SOURCES = new Set(["subagent", "sub_agent", "subAgent", "internal"]);
/** Codex thread_source values that are not the user's conversation. */
const AUTOMATED_THREAD_SOURCES = new Set(["subagent", "guardian_review", "memory_consolidation"]);

const CHUNK = 64 * 1024;
/** Codex puts base instructions in the header line, which can be large. */
const MAX_HEADER_BYTES = 4 * 1024 * 1024;

/** The rollout's first line, or undefined when it isn't fully written (or readable) yet. */
function firstLine(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const file = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
    fd = openSync(file, "r");
    const parts: Buffer[] = [];
    let total = 0;
    while (total < MAX_HEADER_BYTES) {
      const buf = Buffer.alloc(CHUNK);
      const n = readSync(fd, buf, 0, CHUNK, total);
      if (n <= 0) return undefined;
      const nl = buf.subarray(0, n).indexOf(0x0a);
      if (nl >= 0) {
        parts.push(buf.subarray(0, nl));
        return Buffer.concat(parts).toString("utf8");
      }
      parts.push(buf.subarray(0, n));
      total += n;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Where a Codex thread came from, from its rollout header (`session_meta`): sub-agent threads
 * (`source: {subagent: …}`, `thread_source: "subagent"`) and internal ones (guardian review, memory consolidation)
 * are not the user's conversation. "unknown" while the header isn't written or can't be read.
 */
export function rolloutOrigin(path: string | undefined): RolloutOrigin {
  if (!path) return "unknown";
  const line = firstLine(path);
  if (!line) return "unknown";
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return "unknown";
  }
  const r = rec as { type?: unknown; payload?: Record<string, unknown> } | null;
  if (!r || r.type !== "session_meta" || !r.payload) return "unknown";
  const p = r.payload;
  const source = p.source;
  // Exact values only (Codex serializes SessionSource as a lowercase string or a single-key object).
  if (typeof p.thread_source === "string" && AUTOMATED_THREAD_SOURCES.has(p.thread_source)) return "subagent";
  if (typeof source === "string") {
    if (AUTOMATED_SOURCES.has(source)) return "subagent";
    return USER_SOURCES.has(source) ? "user" : "unknown";
  }
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const keys = Object.keys(source);
    if (keys.length !== 1) return "unknown";
    const [key] = keys;
    if (key && AUTOMATED_SOURCES.has(key)) return "subagent";
    if (key === "custom" && typeof (source as Record<string, unknown>).custom === "string") return "user";
  }
  return "unknown";
}
