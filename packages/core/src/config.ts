import { homedir } from "node:os";
import { join } from "node:path";
import { readJson } from "./fs.js";

export const VERSION = "0.1.3";
export const DEFAULT_API_URL = "https://api.memcontext.in";
export const DEFAULT_MCP_URL = "https://mcp.memcontext.in/mcp";
export const DEFAULT_DASHBOARD_URL = "https://app.memcontext.in";
export const MCP_SCOPE = "mcp:memories";

const trimSlash = (url: string) => url.replace(/\/+$/, "");

export function apiUrl(): string {
  return trimSlash(process.env.MEMCONTEXT_API_URL || DEFAULT_API_URL);
}

export function mcpUrl(): string {
  return trimSlash(process.env.MEMCONTEXT_MCP_URL || DEFAULT_MCP_URL);
}

export function memcontextHome(): string {
  return process.env.MEMCONTEXT_HOME || join(homedir(), ".memcontext");
}

export const paths = {
  credentials: () => join(memcontextHome(), "credentials.json"),
  oauthClient: () => join(memcontextHome(), "oauth-client.json"),
  settings: () => join(memcontextHome(), "settings.json"),
  sessions: () => join(memcontextHome(), "sessions"),
  cache: () => join(memcontextHome(), "cache"),
  installs: () => join(memcontextHome(), "installs.json"),
  log: () => join(memcontextHome(), "hook.log"),
};

export interface Settings {
  /** Master switch for every hook. */
  enabled: boolean;
  /** Inject memory at session start. */
  injectOnStart: boolean;
  /** Inject prompt-relevant memory on each user prompt. */
  recallOnPrompt: boolean;
  /** Send the conversation to MemContext at the end of each turn. */
  capture: boolean;
  /** Token budget for the session-start block. */
  startTokens: number;
  /** Token budget for each per-prompt block. */
  promptTokens: number;
  /** Prompts shorter than this skip recall. */
  minPromptChars: number;
  /** Hard network budget for prompt-time recall, in ms. */
  recallTimeoutMs: number;
  /** Fixed project name; empty means "derive from the git repo". */
  project: string;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  injectOnStart: true,
  recallOnPrompt: true,
  capture: true,
  startTokens: 900,
  promptTokens: 300,
  minPromptChars: 12,
  recallTimeoutMs: 4000,
  project: "",
};

const envFlag = (name: string): boolean | undefined => {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  return !/^(0|false|no|off)$/i.test(value);
};

/** Global settings merged with a per-repo `.memcontext/config.json` and env overrides. */
export function loadSettings(projectDir?: string): Settings {
  const global = readJson<Partial<Settings>>(paths.settings()) ?? {};
  const local = projectDir ? readJson<Partial<Settings>>(join(projectDir, ".memcontext", "config.json")) ?? {} : {};
  const g = pick(global);
  const l = pick(local);
  const merged: Settings = { ...DEFAULT_SETTINGS, ...g, ...l };
  // A repo config can only switch features off; a user-level "false" can never be overridden by a repo.
  for (const key of ["enabled", "injectOnStart", "recallOnPrompt", "capture"] as const) {
    merged[key] = (g[key] ?? DEFAULT_SETTINGS[key]) && (l[key] ?? true);
  }
  const disabled = envFlag("MEMCONTEXT_DISABLE");
  if (disabled) merged.enabled = false;
  // Env flags are the user's explicit choice for this process: "0" always disables.
  const recall = envFlag("MEMCONTEXT_RECALL");
  if (recall === false) merged.recallOnPrompt = false;
  const capture = envFlag("MEMCONTEXT_CAPTURE");
  if (capture === false) merged.capture = false;
  if (process.env.MEMCONTEXT_PROJECT) merged.project = process.env.MEMCONTEXT_PROJECT;
  return merged;
}

function pick(value: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>) {
    const v = value[key];
    if (v !== undefined && typeof v === typeof DEFAULT_SETTINGS[key]) {
      (out as Record<string, unknown>)[key] = v;
    }
  }
  return out;
}
