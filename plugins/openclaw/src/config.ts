import { detectProject, normalizeProject } from "@memcontext/plugin-core";

export const PLUGIN_ID = "openclaw-memcontext";
export const PLUGIN_NAME = "MemContext";

export type MemoryCategory = "preference" | "fact" | "decision" | "context";
export type ProjectStrategy = "workspace" | "config" | "none";

export interface MemContextPluginConfig {
  /** Explicit key from plugin config or MEMCONTEXT_OPENCLAW_API_KEY. Unset means core auth (MEMCONTEXT_API_KEY or ~/.memcontext). */
  apiKey?: string;
  apiUrl?: string;
  project?: string;
  projectStrategy: ProjectStrategy;
  /** Inject memory (session block + per-prompt recall). */
  autoRecall: boolean;
  /** Send each finished turn's transcript to MemContext. */
  autoCapture: boolean;
  /** Use personal memory in group/room/other-person conversations too (off: only the operator's main session). */
  allowSharedChats: boolean;
  maxRecallResults: number;
  /** Final capture before /reset. */
  flushOnReset: boolean;
  /** Final capture before compaction and save the compaction summary as the handoff. */
  flushOnCompaction: boolean;
  requestTimeoutMs: number;
  debug: boolean;
}

function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
    const resolved = process.env[name];
    if (!resolved) throw new Error(`Environment variable ${name} is not set`);
    return resolved;
  });
}

const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const clampInt = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;

export function parseConfig(raw: unknown): MemContextPluginConfig {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const str = (key: string) => (typeof input[key] === "string" && (input[key] as string).trim() ? (input[key] as string).trim() : undefined);

  const configuredKey = str("apiKey");
  const apiKey = configuredKey ? resolveEnvVars(configuredKey) : process.env.MEMCONTEXT_OPENCLAW_API_KEY?.trim() || undefined;
  const apiUrl = str("apiUrl");
  const project = str("project");
  const strategy = input.projectStrategy === "config" || input.projectStrategy === "none" ? input.projectStrategy : "workspace";

  return {
    apiKey,
    apiUrl: apiUrl ? resolveEnvVars(apiUrl) : undefined,
    project: project ? normalizeProject(project) || undefined : undefined,
    projectStrategy: strategy,
    autoRecall: bool(input.autoRecall, true),
    autoCapture: bool(input.autoCapture, true),
    allowSharedChats: bool(input.allowSharedChats, false),
    maxRecallResults: clampInt(input.maxRecallResults, 1, 10, 5),
    flushOnReset: bool(input.flushOnReset, true),
    flushOnCompaction: bool(input.flushOnCompaction, true),
    requestTimeoutMs: clampInt(input.requestTimeoutMs, 1000, 30000, 8000),
    debug: input.debug === true,
  };
}

/** Project scope: git remote repo name of the workspace (same rule as every MemContext surface). */
export function resolveProject(config: MemContextPluginConfig, workspaceDir?: string): string | undefined {
  if (config.projectStrategy === "none") return undefined;
  if (config.projectStrategy === "config") return config.project;
  return detectProject(workspaceDir).name ?? config.project;
}

export const configJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    apiKey: { type: "string" },
    apiUrl: { type: "string" },
    project: { type: "string" },
    projectStrategy: { type: "string", enum: ["workspace", "config", "none"] },
    autoRecall: { type: "boolean" },
    autoCapture: { type: "boolean" },
    allowSharedChats: { type: "boolean" },
    maxRecallResults: { type: "number", minimum: 1, maximum: 10 },
    flushOnReset: { type: "boolean" },
    flushOnCompaction: { type: "boolean" },
    requestTimeoutMs: { type: "number", minimum: 1000, maximum: 30000 },
    debug: { type: "boolean" },
  },
} as const;

export const memContextConfigSchema = { jsonSchema: configJsonSchema, parse: parseConfig };
