// Live A/B eval: no memory vs MemContext MCP only vs MCP + MemContext plugin, on real agents.
// Needs MEMCONTEXT_API_KEY (your own account) and logged-in CLIs. Writes results to test/eval/results-<agent>.json.
// Usage: node test/eval/run-eval.mjs claude|codex [--cases recall|handoff|all]
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const agent = process.argv[2] ?? "claude";
const which = process.argv.includes("--cases") ? process.argv[process.argv.indexOf("--cases") + 1] : "all";
const key = process.env.MEMCONTEXT_API_KEY;
if (!key) throw new Error("Set MEMCONTEXT_API_KEY");

const work = mkdtempSync(join(tmpdir(), "mc-eval-"));
function makeRepo(name) {
  const dir = join(work, name);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", `git@github.com:eval/${name}.git`], { cwd: dir });
  return dir;
}
const repo = makeRepo("mc-eval-sandbox");
// Answers that admit not knowing never count as a pass.
const NEG = /don't have|do not have|can't tell|cannot tell|no saved|not sure|unknown|no record|i don't know|couldn't find|not on record/i;

// Recall cases are answered from memories that already exist in the account (saved by other apps).
const RECALL = [
  { id: "pkg-manager", q: "I'm starting a new JavaScript monorepo. Which package manager should I use? Reply in one short line.", expect: [/pnpm/i] },
  { id: "t3-theme", q: "Which theme did I pick for T3 Code? Reply in one short line.", expect: [/matte black/i] },
  { id: "tanstack-css", q: "In a TanStack Start app's __root.tsx, how should I import styles.css for production? Reply in one short line.", expect: [/without|no|avoid|direct|never/i, /\?url/i] },
  { id: "embeddings", q: "Which embedding model and dimension does MemContext use? Reply in one short line.", expect: [/text-embedding-3-large/i, /1[,.\s]?536/] },
  { id: "workspaces-ui", q: "Where should workspace management live in the MemContext dashboard? Reply in one short line.", expect: [/settings/i] },
  { id: "explain-style", q: "How should you format explanations for me? Reply in one short line.", expect: [/skimmable|small sections|plain words|adhd|hinglish/i] },
];

const MCP_CONFIG = join(work, "mcp.json");
writeFileSync(MCP_CONFIG, JSON.stringify({ mcpServers: { memcontext: { type: "http", url: "https://mcp.memcontext.in/mcp", headers: { "MEMCONTEXT-API-KEY": key } } } }));
const EMPTY_MCP = join(work, "empty.json");
writeFileSync(EMPTY_MCP, JSON.stringify({ mcpServers: {} }));

function codexHome(withHooks) {
  const home = join(work, `codex-${withHooks ? "hooks" : "plain"}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  cpSync(join(process.env.HOME, ".codex", "auth.json"), join(home, "auth.json"));
  writeFileSync(join(home, "config.toml"), 'model_reasoning_effort = "medium"\n');
  if (withHooks) {
    const hook = join(root, "plugins", "claude-code", "dist", "hook.cjs");
    const ev = (n, e, t) => ({ hooks: [{ type: "command", command: `node "${hook}" codex ${e}`, timeout: t }] });
    writeFileSync(
      join(home, "hooks.json"),
      JSON.stringify({ hooks: { SessionStart: [ev("SessionStart", "session-start", 15)], UserPromptSubmit: [ev("UserPromptSubmit", "prompt", 8)], Stop: [ev("Stop", "stop", 30)], SessionEnd: [ev("SessionEnd", "session-end", 10)] } }),
    );
  }
  return home;
}

function run(condition, prompt, cwd = repo) {
  // Built-in agent memory (CLAUDE.md, auto memory) is off so only MemContext can supply the answers.
  const env = { ...process.env, MEMCONTEXT_HOME: join(work, `mchome-${condition}`), MEMCONTEXT_API_KEY: key, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
  const t0 = Date.now();
  let out;
  if (agent === "claude") {
    // Prompt goes right after -p: --mcp-config and --allowedTools are variadic and would swallow it.
    const args = ["-p", prompt, "--output-format", "json", "--model", process.env.EVAL_MODEL ?? "sonnet", "--strict-mcp-config"];
    if (condition === "none") args.push("--mcp-config", EMPTY_MCP);
    else args.push("--mcp-config", MCP_CONFIG, "--allowedTools", "mcp__memcontext__search_memory,mcp__memcontext__save_memory,mcp__memcontext__update_memory");
    if (condition === "plugin") args.push("--plugin-dir", join(root, "plugins", "claude-code"));
    const r = spawnSync("claude", args, { cwd, env, encoding: "utf8", timeout: 300_000 });
    try {
      const j = JSON.parse(r.stdout);
      out = { answer: j.result ?? "", turns: j.num_turns ?? 0, cost: j.total_cost_usd ?? 0 };
    } catch {
      out = { answer: `${r.stdout}${r.stderr}`.slice(-400), turns: -1, cost: 0 };
    }
  } else {
    const home = codexHome(condition === "plugin");
    const args = ["exec", "--skip-git-repo-check", "--json"];
    if (condition === "plugin") args.push("--dangerously-bypass-hook-trust");
    if (condition !== "none") args.push("-c", 'mcp_servers.memcontext.url="https://mcp.memcontext.in/mcp"', "-c", 'mcp_servers.memcontext.env_http_headers={"MEMCONTEXT-API-KEY"="MEMCONTEXT_API_KEY"}');
    args.push(prompt);
    const r = spawnSync("codex", args, { cwd, env: { ...env, CODEX_HOME: home }, encoding: "utf8", timeout: 300_000 });
    const events = r.stdout.split("\n").filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
    const msgs = events.filter((e) => e.item?.type === "agent_message").map((e) => e.item.text);
    const tools = events.filter((e) => e.type === "item.completed" && /mcp_tool_call|tool/.test(e.item?.type ?? "")).length;
    out = { answer: msgs.at(-1) ?? `${r.stderr}`.slice(-300), turns: tools + 1, cost: 0 };
  }
  return { ...out, ms: Date.now() - t0 };
}

const conditions = ["none", "mcp", "plugin"];
const results = { agent, date: new Date().toISOString(), recall: [], handoff: [] };

if (which === "all" || which === "recall") {
  for (const c of RECALL) {
    for (const cond of conditions) {
      const r = run(cond, c.q);
      const pass = r.turns >= 0 && !NEG.test(r.answer) && c.expect.every((re) => re.test(r.answer));
      results.recall.push({ case: c.id, condition: cond, pass, ...r });
      console.log(`${pass ? "PASS" : "FAIL"} ${c.id.padEnd(14)} ${cond.padEnd(6)} ${String(r.ms).padStart(6)}ms turns=${r.turns} :: ${r.answer.replace(/\s+/g, " ").slice(0, 110)}`);
    }
  }
}

if (which === "all" || which === "handoff") {
  // Session 1 states facts and leaves work unfinished; session 2 (a new process) must recover them.
  // Each condition gets its own repo (project) and its own facts so nothing leaks between them.
  const FACTS = {
    mcp: { runner: "Vitest", deploy: "Fly.io", feature: "rate-limit middleware in src/rate-limit.ts", checks: [/rate.?limit/i, /test/i, /vitest/i, /fly/i] },
    plugin: { runner: "Jest", deploy: "Render", feature: "audit-log middleware in src/audit-log.ts", checks: [/audit.?log/i, /test/i, /jest/i, /render/i] },
  };
  for (const cond of ["mcp", "plugin"]) {
    const f = FACTS[cond];
    const dir = makeRepo(`mc-eval-${cond}`);
    const s1 = `In this repo we use ${f.runner} for tests and deploy to ${f.deploy}. I finished the ${f.feature}; the next step is writing its tests. I'm stopping for today, so make sure the next session can pick this up.`;
    const r1 = run(cond, s1, dir);
    await new Promise((r) => setTimeout(r, 90_000)); // background extraction of the captured turn
    const r2 = run(cond, "What was I working on in this repo, what's the next step, and which test runner and deploy target do we use? Reply in two short lines.", dir);
    const pass = !/no deploy target|don't know/i.test(r2.answer) && f.checks.every((re) => re.test(r2.answer));
    results.handoff.push({ condition: cond, pass, session1: r1, session2: r2 });
    console.log(`${pass ? "PASS" : "FAIL"} handoff ${cond.padEnd(6)} :: ${r2.answer.replace(/\s+/g, " ").slice(0, 160)}`);
  }
}

const score = (cond) => results.recall.filter((r) => r.condition === cond && r.pass).length;
results.summary = Object.fromEntries(conditions.map((c) => [c, { recall: `${score(c)}/${RECALL.length}`, avgMs: Math.round(results.recall.filter((r) => r.condition === c).reduce((a, r) => a + r.ms, 0) / Math.max(1, results.recall.filter((r) => r.condition === c).length)), handoff: results.handoff.find((h) => h.condition === c)?.pass ?? null }]));
console.log(JSON.stringify(results.summary, null, 2));
writeFileSync(join(root, "test", "eval", `results-${agent}.json`), `${JSON.stringify(results, null, 2)}\n`);
console.log("projects written: mcevalsandbox, mcevalmcp, mcevalplugin (clean up with: node test/eval/cleanup.mjs)");
rmSync(work, { recursive: true, force: true });
