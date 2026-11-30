/** Every agent the hook runner understands. The id is also the `client` stored with memories. */
export const HARNESSES = [
  "claude-code",
  "codex",
  "cursor",
  "gemini-cli",
  "antigravity",
  "copilot",
  "grok",
  "factory",
  "devin",
  "augment",
  "qwen-code",
] as const;

export type Harness = (typeof HARNESSES)[number];

export type HookEvent = "session-start" | "prompt" | "stop" | "pre-compact" | "post-compact" | "session-end" | "post-tool";

export interface HarnessProfile {
  label: string;
  /** How injected context is returned. */
  output: "hook-specific" | "cursor" | "copilot" | "inject-steps" | "none";
  /** Can the prompt hook add context directly? If not, it is deferred to the next post-tool hook. */
  promptInjection: boolean;
  /** Can the session-start hook add context? */
  startInjection: boolean;
  /** When injection is not possible at that moment, can a later post-tool hook deliver it? */
  deferred: boolean;
}

export const PROFILES: Record<Harness, HarnessProfile> = {
  "claude-code": { label: "Claude Code", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
  codex: { label: "Codex", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
  cursor: { label: "Cursor", output: "cursor", promptInjection: false, startInjection: true, deferred: true },
  "gemini-cli": { label: "Gemini CLI", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
  antigravity: { label: "Antigravity", output: "inject-steps", promptInjection: true, startInjection: true, deferred: false },
  copilot: { label: "GitHub Copilot", output: "copilot", promptInjection: false, startInjection: true, deferred: false },
  // Grok ignores stdout of passive hooks (docs.x.ai/build/features/hooks): capture only, memory via skills + MCP.
  grok: { label: "Grok", output: "none", promptInjection: false, startInjection: false, deferred: false },
  factory: { label: "Factory Droid", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
  devin: { label: "Devin", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
  augment: { label: "Augment", output: "hook-specific", promptInjection: false, startInjection: false, deferred: true },
  "qwen-code": { label: "Qwen Code", output: "hook-specific", promptInjection: true, startInjection: true, deferred: false },
};

export function isHarness(value: string): value is Harness {
  return (HARNESSES as readonly string[]).includes(value);
}

/** Map a native hook event name (any casing / vendor) to our event. */
export function normalizeEvent(raw: string): HookEvent | null {
  const key = raw.replace(/[-_\s]/g, "").toLowerCase();
  const map: Record<string, HookEvent> = {
    sessionstart: "session-start",
    userpromptsubmit: "prompt",
    userpromptsubmitted: "prompt",
    beforesubmitprompt: "prompt",
    promptsubmit: "prompt",
    beforeagent: "prompt",
    preinvocation: "prompt",
    prompt: "prompt",
    stop: "stop",
    agentstop: "stop",
    afteragent: "stop",
    postinvocation: "stop",
    precompact: "pre-compact",
    precompress: "pre-compact",
    postcompact: "post-compact",
    postcompaction: "post-compact",
    sessionend: "session-end",
    posttooluse: "post-tool",
    posttool: "post-tool",
  };
  return map[key] ?? null;
}

/** Guess the harness from environment variables when the command line did not say. */
export function detectHarnessFromEnv(env: NodeJS.ProcessEnv = process.env): Harness | null {
  if (env.GROK_HOOK_EVENT || env.GROK_PLUGIN_ROOT) return "grok";
  if (env.CURSOR_PLUGIN_ROOT || env.CURSOR_PROJECT_DIR) return "cursor";
  if (env.DROID_PLUGIN_ROOT) return "factory";
  if (env.AUGMENT_PLUGIN_ROOT) return "augment";
  if (env.COPILOT_PLUGIN_DATA) return "copilot";
  if (env.GEMINI_SESSION_ID || env.GEMINI_PROJECT_DIR) return "gemini-cli";
  if (env.CODEX_HOME || env.CODEX_SANDBOX || (env.PLUGIN_ROOT && env.CLAUDE_PLUGIN_ROOT && !env.CLAUDECODE)) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_PROJECT_DIR) return "claude-code";
  return null;
}
