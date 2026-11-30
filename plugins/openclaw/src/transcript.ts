import { closeSync, openSync, readSync, statSync } from "node:fs";
import { messagesFromRecords, type TranscriptMessage } from "@memcontext/plugin-core";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** OpenClaw wraps channel metadata into the user turn; it is not something the user said. */
function stripChannelMetadata(text: string): string {
  return text
    .replace(/(?:^|\n)[A-Za-z][A-Za-z ]*\(untrusted metadata\):\s*```(?:json)?[\s\S]*?```/gi, "")
    .replace(/<memcontext-memory>[\s\S]*?<\/memcontext-memory>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/** OpenClaw session messages (user / assistant / toolResult…) -> chat transcript. */
export function transcriptFromOpenClaw(messages: readonly unknown[]): TranscriptMessage[] {
  const records: Array<{ role: string; content: string; timestamp?: string }> = [];
  for (const m of messages) {
    if (!isRecord(m) || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = stripChannelMetadata(textOf(m.content));
    if (!text) continue;
    const ts = typeof m.timestamp === "number" || typeof m.timestamp === "string" ? new Date(m.timestamp) : undefined;
    records.push({ role: m.role, content: text, ...(ts && !Number.isNaN(ts.getTime()) ? { timestamp: ts.toISOString() } : {}) });
  }
  return messagesFromRecords(records);
}

/** Text of the most recent compaction entry in a session JSONL file, if any. */
export function readCompactionSummary(file: string | undefined, maxBytes = 512 * 1024): string | undefined {
  if (!file) return undefined;
  try {
    const size = statSync(file).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n").reverse();
    for (const line of lines) {
      if (!line.includes("compaction")) continue;
      try {
        const entry: unknown = JSON.parse(line);
        if (isRecord(entry) && entry.type === "compaction" && typeof entry.summary === "string") return entry.summary;
      } catch {
        // Partial first line of the tail window.
      }
    }
  } catch {
    // Missing or unreadable file.
  }
  return undefined;
}
