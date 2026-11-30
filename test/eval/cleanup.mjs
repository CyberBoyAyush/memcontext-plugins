// Deletes memories that the live tests/evals wrote into the test projects, and closes their handoffs.
// Usage: MEMCONTEXT_API_KEY=… node test/eval/cleanup.mjs [project …]
const key = process.env.MEMCONTEXT_API_KEY;
if (!key) throw new Error("Set MEMCONTEXT_API_KEY");
const api = (process.env.MEMCONTEXT_API_URL || "https://api.memcontext.in").replace(/\/+$/, "");
const projects = process.argv.slice(2).length ? process.argv.slice(2) : ["mcevalsandbox", "mcevalmcp", "mcevalplugin", "mcplugine2e", "shopfront"];
const headers = { "X-API-Key": key, "Content-Type": "application/json", "X-MemContext-Client": "memcontext-plugin-tests" };

for (const project of projects) {
  let total = 0;
  for (;;) {
    const res = await fetch(`${api}/api/memories?project=${project}&limit=100`, { headers });
    if (!res.ok) throw new Error(`list ${project}: ${res.status} ${await res.text()}`);
    const { memories = [] } = await res.json();
    const ids = memories.filter((m) => (m.project ?? "") === project).map((m) => m.id);
    if (!ids.length) break;
    const del = await fetch(`${api}/api/memories/bulk`, { method: "DELETE", headers, body: JSON.stringify({ ids }) });
    if (!del.ok) throw new Error(`delete ${project}: ${del.status} ${await del.text()}`);
    total += ids.length;
  }
  await fetch(`${api}/api/memories/handoff`, { method: "PUT", headers, body: JSON.stringify({ done: true, project }) });
  console.log(`${project}: deleted ${total} memories, closed handoff`);
}
