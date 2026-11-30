import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface MockMemory {
  id: string;
  content: string;
  category?: string;
  project?: string;
  createdAt?: string;
}

/**
 * Minimal in-memory MemContext API: /context does keyword search over stored memories,
 * /ingest stores raw messages, /handoff keeps one note per project.
 */
export class MockMemContextApi {
  requests: RecordedRequest[] = [];
  memories: MockMemory[] = [];
  handoffs = new Map<string, MockMemory>();
  ingested: Array<{ sessionId: string; messages: Array<{ role: string; content: string }>; final?: boolean; project?: string; client?: string }> = [];
  apiKey = "mc_test_key";
  delayMs = 0;
  /** Refuse ingests with a 503 (simulates the network failing at exit). */
  failIngest = false;
  private server: Server | null = null;
  url = "";

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        const body: unknown = raw ? JSON.parse(raw) : undefined;
        const rec: RecordedRequest = { method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body };
        this.requests.push(rec);
        const send = (status: number, data: unknown) => {
          setTimeout(() => {
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(data));
          }, this.delayMs);
        };
        const authed = req.headers["x-api-key"] === this.apiKey || req.headers.authorization === `Bearer ${this.apiKey}`;
        if (!authed) return send(401, { error: "Unauthorized" });
        this.route(rec, send);
      });
    });
    await new Promise<void>((r) => this.server?.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  private route(rec: RecordedRequest, send: (s: number, d: unknown) => void): void {
    const project = rec.query.project;
    if (rec.method === "GET" && rec.path === "/api/memories/context") {
      const q = (rec.query.query ?? "").toLowerCase();
      const words = q.split(/\W+/).filter((w) => w.length > 3);
      const scoped = this.memories.filter((m) => !m.project || !project || m.project === project);
      const prefs = scoped.filter((m) => m.category === "preference");
      const relevant = q ? scoped.filter((m) => words.some((w) => m.content.toLowerCase().includes(w))) : scoped.slice(0, 8);
      const handoff = project ? this.handoffs.get(project) ?? null : null;
      const lines = [...(handoff ? [`## In progress\n- ${handoff.content}`] : []), ...prefs.map((p) => `- ${p.content}`), ...relevant.map((m) => `- ${m.content}`)];
      return send(200, {
        text: `<memcontext>\nMemory from the user's other AI apps.\n\n${lines.join("\n") || "(no relevant memory yet)"}\n</memcontext>`,
        handoff,
        preferences: prefs.map((m) => ({ ...m, relevance: 1 })),
        memories: relevant.filter((m) => m.category !== "preference").map((m) => ({ ...m, relevance: 0.8 })),
      });
    }
    if (rec.method === "POST" && rec.path === "/api/memories/ingest") {
      if (this.failIngest) return send(503, { error: "unavailable" });
      const b = rec.body as MockMemContextApi["ingested"][number];
      this.ingested.push(b);
      return send(202, { accepted: 1, skipped: 0, jobIds: ["j1"] });
    }
    if (rec.method === "PUT" && rec.path === "/api/memories/handoff") {
      const b = rec.body as { content?: string; done?: boolean; project?: string };
      const key = b.project ?? "";
      if (b.done) this.handoffs.delete(key);
      else if (b.content) this.handoffs.set(key, { id: `h-${key}`, content: b.content, project: key });
      return send(200, { status: "saved" });
    }
    if (rec.method === "GET" && rec.path === "/api/memories/handoff") {
      return send(200, { handoff: this.handoffs.get(project ?? "") ?? null });
    }
    send(404, { error: "not found" });
  }
}
