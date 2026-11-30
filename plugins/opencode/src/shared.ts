import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mcpUrl, type Settings, type TranscriptMessage } from "@memcontext/plugin-core";
import type { V1MessageWithParts, V2SessionMessage } from "./types.js";

export const PLUGIN_ID = "memcontext";
export const MCP_NAME = "memcontext";

export interface PluginOptions {
  /** Register the remote MemContext MCP server (default true). */
  mcp: boolean;
  /** Register the bundled skills (default true). */
  skills: boolean;
  /** Fixed project name. */
  project?: string;
  /** Override the client name stored with memories. */
  client?: string;
  /** Idle debounce before a turn is captured. */
  captureDelayMs: number;
  settings: Partial<Settings>;
}

export function parseOptions(raw: Record<string, unknown> | undefined): PluginOptions {
  const o = raw ?? {};
  const settings: Partial<Settings> = {};
  if (typeof o.recall === "boolean") settings.recallOnPrompt = o.recall;
  if (typeof o.capture === "boolean") settings.capture = o.capture;
  if (typeof o.injectOnStart === "boolean") settings.injectOnStart = o.injectOnStart;
  return {
    mcp: o.mcp !== false,
    skills: o.skills !== false,
    project: typeof o.project === "string" && o.project ? o.project : undefined,
    client: typeof o.client === "string" && o.client ? o.client : undefined,
    captureDelayMs: typeof o.captureDelayMs === "number" && o.captureDelayMs >= 0 ? o.captureDelayMs : 1500,
    settings,
  };
}

/** Kilo is an OpenCode fork; tell them apart so memories record the right app. */
export function detectClient(): "kilo" | "opencode" {
  const hay = [process.execPath, process.argv[0] ?? "", process.argv[1] ?? ""].join(" ").toLowerCase();
  if (/\bkilo(code)?\b/.test(hay) || Object.keys(process.env).some((k) => k.startsWith("KILO_"))) return "kilo";
  return "opencode";
}

export interface BundledSkill {
  name: string;
  description?: string;
  dir: string;
  path: string;
  content: string;
}

/** dist/index.js -> ../skills; src/*.ts (tests) -> repo skills/. */
export function skillsDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "skills"), join(here, "..", "..", "..", "skills")]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function loadSkills(dir = skillsDir()): BundledSkill[] {
  if (!dir) return [];
  const out: BundledSkill[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name, "SKILL.md");
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    const front = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? "";
    const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(front)?.[1]?.trim();
    out.push({ name: field("name") ?? name, description: field("description"), dir: join(dir, name), path, content });
  }
  return out;
}

const sameUrl = (a: string | undefined, b: string) => !!a && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** True when the user already configured MemContext under any name. */
export function hasMemcontextServer(entries: Iterable<readonly [string, { url?: string } | object]>): boolean {
  const url = mcpUrl();
  for (const [name, config] of entries) {
    if (name === MCP_NAME) return true;
    if ("url" in config && typeof config.url === "string" && sameUrl(config.url, url)) return true;
  }
  return false;
}

const iso = (value: number | string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

/** V2 session messages -> transcript. Only real user prompts and assistant text. */
export function transcriptFromV2(messages: readonly V2SessionMessage[]): Array<TranscriptMessage & { id: string }> {
  const out: Array<TranscriptMessage & { id: string }> = [];
  for (const m of messages) {
    if (m.type === "user" && "text" in m) {
      if (m.metadata && m.metadata.memcontext) continue;
      const text = m.text.trim();
      if (text) out.push({ id: m.id, role: "user", content: text, at: iso(m.time?.created) });
    } else if (m.type === "assistant" && "content" in m) {
      const text = m.content
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) out.push({ id: m.id, role: "assistant", content: text, at: iso(m.time?.created) });
    }
  }
  return out;
}

/** V1 session messages -> transcript. Synthetic/ignored parts (ours included) are skipped. */
export function transcriptFromV1(messages: readonly V1MessageWithParts[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const { info, parts } of messages) {
    if (info.role !== "user" && info.role !== "assistant") continue;
    if (info.summary === true) continue;
    const text = parts
      .filter((p) => p.type === "text" && !p.synthetic && !p.ignored && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) out.push({ role: info.role, content: text, at: iso(info.time?.created) });
  }
  return out;
}

/**
 * Keeps a session transcript append-only across compaction: messages are keyed by id,
 * so a shorter post-compaction view never shrinks what was already captured.
 */
export class TranscriptLog {
  private readonly order: string[] = [];
  private readonly byId = new Map<string, TranscriptMessage>();

  get(id: string): TranscriptMessage | undefined {
    return this.byId.get(id);
  }

  merge(messages: ReadonlyArray<TranscriptMessage & { id: string }>): TranscriptMessage[] {
    for (const m of messages) {
      if (!this.byId.has(m.id)) this.order.push(m.id);
      this.byId.set(m.id, m);
    }
    return this.order.map((id) => this.byId.get(id)).filter((m): m is TranscriptMessage => !!m);
  }
}
