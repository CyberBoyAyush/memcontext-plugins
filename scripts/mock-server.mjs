// Local stand-in for the MemContext API, for end-to-end tests without real credentials.
// Usage: node scripts/mock-server.mjs [--port 4999] [--seed seed.json] [--log requests.jsonl]
// Auth: X-API-Key: mc_test_key (or Bearer mc_test_key). Endpoints: /api/memories/{context,ingest,handoff}.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const port = Number(arg("port", "4999"));
const logFile = arg("log", "");
const seed = arg("seed", "");
const KEY = process.env.MOCK_API_KEY || "mc_test_key";

let memories = seed ? JSON.parse(readFileSync(seed, "utf8")) : [{ id: "p1", content: "User prefers pnpm over npm for JavaScript projects", category: "preference" }];
const handoffs = new Map();
const ingested = [];

const send = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      return send(res, 400, { error: "bad json" });
    }
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ t: Date.now(), method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), client: req.headers["x-memcontext-client"], body })}\n`);
    if (url.pathname === "/health") return send(res, 200, { ok: true, memories: memories.length, ingested: ingested.length });
    if (url.pathname === "/debug") return send(res, 200, { memories, ingested, handoffs: Object.fromEntries(handoffs) });
    const authed = req.headers["x-api-key"] === KEY || req.headers.authorization === `Bearer ${KEY}`;
    if (!authed) return send(res, 401, { error: "Unauthorized" });
    const project = url.searchParams.get("project") ?? undefined;
    if (req.method === "GET" && url.pathname === "/api/memories/context") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const words = q.split(/\W+/).filter((w) => w.length > 3);
      const scoped = memories.filter((m) => !m.project || !project || m.project === project);
      const prefs = scoped.filter((m) => m.category === "preference");
      const relevant = (q ? scoped.filter((m) => words.some((w) => m.content.toLowerCase().includes(w))) : scoped).filter((m) => m.category !== "preference");
      const handoff = project ? handoffs.get(project) ?? null : null;
      const lines = [...(handoff ? [`## In progress\n- ${handoff.content}`] : []), ...prefs.map((m) => `- ${m.content}`), ...relevant.map((m) => `- ${m.content}`)];
      return send(res, 200, {
        text: `<memcontext>\nMemory from the user's other AI apps.\n\n${lines.join("\n") || "(no relevant memory yet)"}\n</memcontext>`,
        handoff,
        preferences: prefs.map((m) => ({ ...m, relevance: 1, createdAt: new Date().toISOString() })),
        memories: relevant.map((m) => ({ ...m, relevance: 0.8, createdAt: new Date().toISOString() })),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/memories/ingest") {
      ingested.push({ ...body, client: body?.client ?? req.headers["x-memcontext-client"] });
      return send(res, 202, { accepted: 1, skipped: 0, jobIds: ["job"] });
    }
    if (req.method === "PUT" && url.pathname === "/api/memories/handoff") {
      const key = body?.project ?? "";
      if (body?.done) handoffs.delete(key);
      else handoffs.set(key, { id: `h-${key}`, content: body?.content ?? "" });
      return send(res, 200, { status: "saved" });
    }
    if (req.method === "GET" && url.pathname === "/api/memories/handoff") return send(res, 200, { handoff: handoffs.get(project ?? "") ?? null });
    if (req.method === "POST" && url.pathname === "/api/memories") {
      memories = [...memories, { id: `m${memories.length + 1}`, ...body }];
      return send(res, 201, { id: `m${memories.length}`, status: "saved" });
    }
    send(res, 404, { error: "not found" });
  });
}).listen(port, "127.0.0.1", () => console.log(`mock MemContext API on http://127.0.0.1:${port} (key ${KEY})`));
