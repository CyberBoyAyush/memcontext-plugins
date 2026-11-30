import type { MemoryCategory } from "./config.js";

const SENSITIVE_PATTERNS = [
  /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|password|passwd|secret|bearer)\b/i,
  /\b(sk|mc|sm)_[a-z0-9_-]{10,}\b/i,
  /https?:\/\/[^\s:@]+:[^\s@]+@/i,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----/i,
];

export function containsSensitiveContent(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

export function inferCategory(content: string): MemoryCategory {
  const text = content.toLowerCase();
  if (["prefer", "i like", "i dislike", "always use", "never use"].some((p) => text.includes(p))) return "preference";
  if (["we decided", "decision", "we will use", "we're going to use", "chosen"].some((p) => text.includes(p))) return "decision";
  if (["my name is", "i am ", "project uses", "repo uses", "domain is"].some((p) => text.includes(p))) return "fact";
  return "context";
}

export function formatRelativeDate(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) return "";
  const minutes = Math.floor((Date.now() - timestamp.getTime()) / 60000);
  if (minutes < 60) return `${Math.max(minutes, 1)}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
