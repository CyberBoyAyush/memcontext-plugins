import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { ContextResponse } from "../../src/api.js";

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Record<string, unknown> | null;
}

export interface MockApiOptions {
  context?: (query: URLSearchParams) => ContextResponse;
  /** Respond to every request with this status (e.g. 401). */
  status?: number;
}

export interface MockApi {
  calls: RecordedCall[];
  ingests: () => RecordedCall[];
  contexts: () => RecordedCall[];
  restore: () => void;
}

const ENV_KEYS = ["MEMCONTEXT_API_KEY", "MEMCONTEXT_API_URL", "MEMCONTEXT_HOME", "MEMCONTEXT_PROJECT", "MEMCONTEXT_DISABLE", "MEMCONTEXT_RECALL", "MEMCONTEXT_CAPTURE"];

export const defaultContext = (query: URLSearchParams): ContextResponse =>
  query.get("query")
    ? { text: "<memcontext>recall</memcontext>", memories: [{ id: `m-${query.get("query")?.length}`, content: `Remembered fact about ${query.get("query")?.slice(0, 20)}` }] }
    : { text: "<memcontext>\nUser prefers pnpm.\n</memcontext>", preferences: [{ id: "p1", content: "User prefers pnpm." }] };

/** Stub global fetch with a fake MemContext API and isolate ~/.memcontext in a temp dir. */
export function mockApi(options: MockApiOptions = {}): MockApi {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkdtempSync(join(tmpdir(), "mc-test-"));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.MEMCONTEXT_HOME = home;
  process.env.MEMCONTEXT_API_KEY = "mc_test_key";
  process.env.MEMCONTEXT_API_URL = "http://memcontext.test";

  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, headers: new Headers(init?.headers), body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (options.status) return json({ error: "nope" }, options.status);
    if (url.pathname === "/api/memories/context") return json((options.context ?? defaultContext)(url.searchParams));
    if (url.pathname === "/api/memories/ingest") return json({ accepted: 1, skipped: 0 });
    if (url.pathname === "/api/memories/handoff") return json({ ok: true });
    if (url.pathname === "/api/memories/search") return json({ memories: [{ id: "s1", content: "Search hit", relevance: 0.9 }] });
    if (url.pathname === "/api/memories") return json({ id: "new", status: "saved" });
    return json({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    calls,
    ingests: () => calls.filter((c) => c.path === "/api/memories/ingest"),
    contexts: () => calls.filter((c) => c.path === "/api/memories/context"),
    restore: () => {
      vi.unstubAllGlobals();
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Let queued promises and zero-delay timers settle. */
export const flush = async (ms = 0): Promise<void> => {
  await new Promise((r) => setTimeout(r, ms));
  await new Promise((r) => setImmediate(r));
};
