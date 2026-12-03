import { apiUrl, VERSION } from "./config.js";
import { createHash } from "node:crypto";
import { accountFingerprint, getAuthHeader } from "./auth.js";
import { focusQuery } from "./transcript.js";

export interface TranscriptMessage {
  role: "user" | "assistant";
  content: string;
  at?: string;
  /** Host message id, when known (used locally only; never sent). */
  id?: string;
}

export interface ContextMemory {
  id: string;
  content: string;
  category?: string;
  project?: string;
  client?: string;
  relevance?: number;
}

export interface ContextResponse {
  text: string;
  tokens?: number;
  handoff?: { id: string; content: string } | null;
  preferences?: ContextMemory[];
  memories?: ContextMemory[];
  /** Ids actually rendered into `text` (newer servers). */
  included?: string[];
}

export interface IngestResponse {
  accepted: number;
  skipped: number;
  deferred?: number;
  redacted?: number;
  limitExceeded?: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The credential in use is not the one this upload was bound to (account switched). */
export class AccountChangedError extends Error {
  constructor() {
    super("MemContext account changed; upload stopped");
  }
}

export class NotAuthenticatedError extends Error {
  constructor() {
    super("MemContext is not connected. Run: npx memcontext-plugin login");
  }
}

export interface ClientOptions {
  /** App name stored with each memory, e.g. "claude-code". */
  client: string;
  timeoutMs?: number;
  /** Explicit API key (plugin config); overrides env and saved credentials. */
  apiKey?: string;
  /** Explicit API base URL; overrides MEMCONTEXT_API_URL. */
  apiUrl?: string;
}

export class MemContextClient {
  constructor(private readonly options: ClientOptions) {}

  /** Account identity this client writes to (explicit key/URL, else the shared sign-in). */
  fingerprint(): string | null {
    if (this.options.apiKey) {
      return createHash("sha256").update(`${(this.options.apiUrl ?? apiUrl()).replace(/\/+$/, "")}|key:${this.options.apiKey}`).digest("hex").slice(0, 16);
    }
    return accountFingerprint(this.options.apiUrl);
  }

  private async request<T>(method: string, path: string, init: { query?: Record<string, string | number | undefined>; body?: unknown; timeoutMs?: number; expectAccount?: string | null } = {}): Promise<T> {
    const base = this.options.apiUrl ? this.options.apiUrl.replace(/\/+$/, "") : apiUrl();
    // Credentials are resolved for the actual destination, never for a different origin.
    const auth = this.options.apiKey ? { headers: { "X-API-Key": this.options.apiKey }, account: this.fingerprint() ?? "" } : await getAuthHeader({ target: base });
    if (!auth) throw new NotAuthenticatedError();
    // The credential actually sent must be the one the caller bound this write to.
    if (init.expectAccount !== undefined && auth.account !== init.expectAccount) throw new AccountChangedError();
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: {
        ...auth.headers,
        Accept: "application/json",
        "User-Agent": `memcontext-plugin/${VERSION} (${this.options.client})`,
        "X-MemContext-Client": this.options.client,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? this.options.timeoutMs ?? 8000),
    });
    if (!res.ok) {
      // Only the status and the API's short error code/message go into errors (and logs), never bodies.
      const text = await res.text().catch(() => "");
      let message = "";
      try {
        const body = JSON.parse(text) as { error?: string; message?: string };
        message = String(body.error ?? body.message ?? "").slice(0, 120);
      } catch {
        message = "";
      }
      throw new ApiError(`MemContext ${method} ${path} failed (${res.status})${message ? `: ${message}` : ""}`, res.status);
    }
    return (await res.json()) as T;
  }

  context(params: { query?: string; project?: string; maxTokens?: number; exclude?: readonly string[]; timeoutMs?: number; expectAccount?: string | null }): Promise<ContextResponse> {
    // Newest ids last; 60 keeps the URL small (the server accepts up to 100).
    const exclude = params.query !== undefined && params.exclude?.length ? params.exclude.slice(-60).join(",") : undefined;
    return this.request<ContextResponse>("GET", "/api/memories/context", {
      query: { query: params.query === undefined ? undefined : focusQuery(params.query), project: params.project, maxTokens: params.maxTokens, exclude },
      timeoutMs: params.timeoutMs,
      expectAccount: params.expectAccount,
    });
  }

  ingest(params: { sessionId: string; messages: TranscriptMessage[]; project?: string; final?: boolean; handoff?: { content?: string; done?: boolean }; timeoutMs?: number; expectAccount?: string | null }): Promise<IngestResponse> {
    const { timeoutMs, expectAccount, ...body } = params;
    const messages = body.messages.map((m) => ({ role: m.role, content: m.content, ...(m.at ? { at: m.at } : {}) }));
    return this.request<IngestResponse>("POST", "/api/memories/ingest", {
      body: { ...body, messages, client: this.options.client },
      timeoutMs: timeoutMs ?? 20_000,
      expectAccount,
    });
  }

  getHandoff(project?: string): Promise<{ handoff: { id: string; content: string } | null }> {
    return this.request("GET", "/api/memories/handoff", { query: { project } });
  }

  setHandoff(params: { content?: string; done?: boolean; project?: string; expectAccount?: string | null }): Promise<unknown> {
    const { expectAccount, ...body } = params;
    return this.request("PUT", "/api/memories/handoff", { body: { ...body, client: this.options.client }, expectAccount });
  }

  search(params: { query: string; project?: string; limit?: number; expectAccount?: string | null }): Promise<{ memories: ContextMemory[] }> {
    return this.request("GET", "/api/memories/search", { query: { query: params.query, project: params.project, limit: params.limit ?? 5 }, expectAccount: params.expectAccount });
  }

  /**
   * `agent: true` for a save the AI decided on by itself (a memory tool): the server keeps it only when it is
   * durable knowledge, like MCP save_memory. Saves the user asked for directly (e.g. /remember) omit it.
   */
  save(params: { content: string; category?: string; project?: string; agent?: boolean; expectAccount?: string | null }): Promise<{ id?: string; status?: string; message?: string }> {
    const { expectAccount, agent, ...body } = params;
    return this.request("POST", "/api/memories", { body: { ...body, source: agent ? "mcp" : "api", client: this.options.client }, expectAccount });
  }

  list(params: { project?: string; limit?: number } = {}): Promise<{ memories: ContextMemory[] }> {
    return this.request("GET", "/api/memories", { query: { project: params.project, limit: params.limit ?? 50 } });
  }

  delete(id: string): Promise<unknown> {
    return this.request("DELETE", `/api/memories/${encodeURIComponent(id)}`);
  }
}
