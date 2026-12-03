import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mcpUrl, type Settings, type TranscriptMessage } from "@memcontext/plugin-core";
import type { V1MessageWithParts, V2RequestMessage, V2SessionInfo, V2SessionMessage } from "./types.js";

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
  /** Also inject memory into and capture sub-agent (child) sessions (default false). */
  subagents: boolean;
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
    subagents: o.subagents === true,
    settings,
  };
}

/**
 * Sessions other apps create for one-off generation (T3 Code titles, branch names, commit messages) and delete
 * right after: their prompt is a template, not something the user said.
 */
const HELPER_SESSION_TITLES = [/^T3 Code (re)?generate[A-Z]\w*$/];

/**
 * Whether a session should be left alone (no memory injected, nothing captured): sub-agent sessions, whose
 * "user" turn is the parent agent's brief (their findings flow back into the parent session, which is
 * captured), and helper sessions of other apps.
 */
export function isIgnoredSession(info: V2SessionInfo | undefined, options: Pick<PluginOptions, "subagents">): boolean {
  if (!info) return false;
  if (info.parentID && !options.subagents) return true;
  return typeof info.title === "string" && HELPER_SESSION_TITLES.some((re) => re.test(info.title ?? ""));
}

export type SessionVerdict = "eligible" | "ignored";

export interface SessionClassifier {
  /** The verdict, or undefined while it can't be told (lookup failed or timed out; asked again next time). */
  classify(sessionID: string): Promise<SessionVerdict | undefined>;
  /** A cached verdict, without a lookup. */
  known(sessionID: string): SessionVerdict | undefined;
  forget(sessionID: string): void;
}

/**
 * Classifies sessions from their info (see isIgnoredSession). Only confirmed answers are cached; without a session
 * lookup every session stays unknown.
 */
export function sessionClassifier(
  lookup: ((sessionID: string) => Promise<unknown>) | undefined,
  options: Pick<PluginOptions, "subagents">,
  onEligible: (sessionID: string, subagent: boolean) => void,
  timeoutMs = 3000,
): SessionClassifier {
  const verdicts = new Map<string, SessionVerdict>();
  const children = new Set<string>();
  const pending = new Map<string, Promise<SessionVerdict | undefined>>();
  const settle = (sessionID: string, verdict: SessionVerdict | undefined) => {
    pending.delete(sessionID);
    if (verdict) verdicts.set(sessionID, verdict);
    if (verdict === "eligible") onEligible(sessionID, children.has(sessionID));
    return verdict;
  };
  return {
    known: (sessionID) => verdicts.get(sessionID),
    forget: (sessionID) => void verdicts.delete(sessionID),
    classify(sessionID) {
      const known = verdicts.get(sessionID);
      if (known) return Promise.resolve(known);
      // No way to tell a sub-agent or helper from the user's session: fail closed (nothing injected or captured).
      if (!lookup) return Promise.resolve(undefined);
      let p = pending.get(sessionID);
      if (!p) {
        const ask = Promise.resolve()
          .then(() => lookup(sessionID))
          .then((res): SessionVerdict | undefined => {
            const info = unwrapSessionInfo(res);
            if (info?.parentID) children.add(sessionID);
            return info ? (isIgnoredSession(info, options) ? "ignored" : "eligible") : undefined;
          });
        p = new Promise<SessionVerdict | undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), timeoutMs);
          ask.then(
            (v) => (clearTimeout(timer), resolve(v)),
            () => (clearTimeout(timer), resolve(undefined)),
          );
        }).then((v) => settle(sessionID, v));
        pending.set(sessionID, p);
      }
      return p;
    },
  };
}

/** Session.Info from a host call that may or may not wrap it in `{ data }`. */
export function unwrapSessionInfo(res: unknown): V2SessionInfo | undefined {
  if (!res || typeof res !== "object") return undefined;
  const r = res as { data?: unknown; id?: unknown; parentID?: unknown; title?: unknown };
  const info = r.data && typeof r.data === "object" ? (r.data as V2SessionInfo) : (r as V2SessionInfo);
  return "id" in info || "parentID" in info || "title" in info ? info : undefined;
}

/** Names of every configured MCP server that is MemContext (by name or URL). */
export function memcontextServerNames(entries: Iterable<readonly [string, { url?: string } | object]>): string[] {
  const url = mcpUrl();
  const names: string[] = [];
  for (const [name, config] of entries) {
    if (name === MCP_NAME || ("url" in config && typeof config.url === "string" && sameUrl(config.url, url))) names.push(name);
  }
  return names;
}

/** OpenCode's effective id of an MCP tool: `<server>_<tool>`, other characters replaced by "_". */
export function mcpToolId(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${clean(server)}_${clean(tool)}`;
}

/** The entry-point tools agents must find without searching the Code Mode catalog first. */
export const PINNED_TOOLS = ["search_memory", "save_memory"] as const;

/**
 * Appends `text` to one user message of an outgoing request (by its stored id). Idempotent, and never mutates
 * the host's content array (a new array is assigned). Returns false when the message isn't there or can't be
 * edited.
 */
export function appendToMessage(messages: V2RequestMessage[], id: string, text: string): boolean {
  const message = messages.find((m) => m.role === "user" && m.id === id);
  if (!message) return false;
  try {
    const content: unknown[] = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : [];
    if (!Array.isArray(message.content) && typeof message.content !== "string") return false;
    const has = content.some((p) => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && (p as { text?: unknown }).text === text);
    if (!has) message.content = [...content, { type: "text", text }];
    return true;
  } catch {
    return false;
  }
}

/** Id of the newest user message in an outgoing request. */
export function lastUserMessageId(messages: readonly V2RequestMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user" && m.id) return m.id;
  }
  return undefined;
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
  return memcontextServerNames(entries).length > 0;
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
