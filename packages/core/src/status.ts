import { apiUrl, loadSettings, mcpUrl, VERSION } from "./config.js";
import { getAuthHeader, loadCredentials } from "./auth.js";
import { MemContextClient } from "./api.js";
import { detectProject } from "./project.js";

export interface StatusReport {
  version: string;
  api: string;
  mcp: string;
  auth: "env" | "api_key" | "oauth" | "none";
  connected: boolean;
  project?: string;
  memoriesFound?: number;
  handoff?: string;
  error?: string;
  enabled: boolean;
}

/** Connection check used by `memcontext-plugin status` and the in-agent status command. */
export async function getStatus(cwd = process.cwd()): Promise<StatusReport> {
  const settings = loadSettings(cwd);
  const project = detectProject(cwd, settings.project || undefined).name;
  const auth = await getAuthHeader().catch(() => null);
  const report: StatusReport = {
    version: VERSION,
    api: apiUrl(),
    mcp: mcpUrl(),
    auth: auth?.source ?? (loadCredentials() ? "oauth" : "none"),
    connected: false,
    project,
    enabled: settings.enabled,
  };
  if (!auth) return report;
  try {
    const ctx = await new MemContextClient({ client: "memcontext-plugin" }).context({ project, maxTokens: 300, timeoutMs: 8000 });
    report.connected = true;
    report.memoriesFound = (ctx.memories?.length ?? 0) + (ctx.preferences?.length ?? 0) + (ctx.handoff ? 1 : 0);
    report.handoff = ctx.handoff?.content;
  } catch (error) {
    report.error = (error as Error).message;
  }
  return report;
}

export function formatStatus(r: StatusReport): string {
  return [
    `MemContext plugin v${r.version}`,
    `  connection: ${r.connected ? "connected" : r.auth === "none" ? "not connected (run: npx memcontext-plugin login)" : `error: ${r.error ?? "unknown"}`}`,
    `  auth:       ${r.auth}`,
    `  project:    ${r.project ?? "(none — outside a project)"}`,
    `  hooks:      ${r.enabled ? "enabled" : "disabled"}`,
    ...(r.connected ? [`  memory:     ${r.memoriesFound ?? 0} item(s) loaded for this project${r.handoff ? `\n  in progress: ${r.handoff.slice(0, 160)}` : ""}`] : []),
  ].join("\n");
}
