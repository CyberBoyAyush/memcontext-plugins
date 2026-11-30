// Static checks for every plugin and marketplace. `--external` also runs the vendors' own validators when installed.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const fail = (msg) => errors.push(msg);
const rel = (p) => relative(root, p);

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    if (n === "node_modules" || n === "src" || n === "test" || n === "__pycache__") return [];
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
}

// 1. Every JSON file parses.
const jsonFiles = [...walk(join(root, "plugins")), ...[".claude-plugin", ".cursor-plugin", ".agents", ".grok-plugin", ".factory-plugin", ".augment-plugin", ".github"].flatMap((d) => walk(join(root, d)))].filter(
  (f) => f.endsWith(".json") && !f.includes("package-lock"),
);
const parsed = new Map();
for (const f of jsonFiles) {
  try {
    parsed.set(f, JSON.parse(readFileSync(f, "utf8")));
  } catch (e) {
    fail(`${rel(f)}: invalid JSON (${e.message})`);
  }
}

// 2. Marketplace entries point at real plugin folders.
for (const [f, data] of parsed) {
  if (!f.endsWith("marketplace.json")) continue;
  const base = f.includes(`${join(".github", "plugin")}`) || f.includes(join(".agents", "plugins")) ? join(dirname(f), "..", "..") : join(dirname(f), "..");
  for (const p of data.plugins ?? []) {
    const src = typeof p.source === "string" ? p.source : (p.source?.path ?? null);
    if (!src) continue;
    if (!existsSync(join(base, src))) fail(`${rel(f)}: source ${src} does not exist`);
    if (p.name !== "memcontext") fail(`${rel(f)}: plugin entry name must be "memcontext"`);
  }
}

// 3. Hook commands reference a bundled runner that exists.
for (const [f, data] of parsed) {
  if (!/hooks(\.v1)?\.json$/.test(f)) continue;
  const pluginDir = f.includes(`${join("plugins", "antigravity")}`) || f.endsWith(join("devin", "hooks.json")) ? dirname(f) : f.includes("com.github.copilot") ? join(dirname(f), "..", "..") : join(dirname(f), "..");
  const text = JSON.stringify(data);
  const commands = [...text.matchAll(/hook\.cjs\\?"? ([a-z-]+) ([a-z-]+)/g)];
  if (!commands.length) fail(`${rel(f)}: no MemContext hook commands found`);
  if (!existsSync(join(pluginDir, "dist", "hook.cjs"))) fail(`${rel(f)}: ${rel(join(pluginDir, "dist", "hook.cjs"))} missing (run pnpm build)`);
  for (const [, harness, event] of commands) {
    if (!["session-start", "prompt", "stop", "pre-compact", "post-compact", "session-end", "post-tool"].includes(event)) fail(`${rel(f)}: unknown event ${event}`);
    if (!/^[a-z][a-z-]+$/.test(harness)) fail(`${rel(f)}: bad harness ${harness}`);
  }
}

// 4. Skills: frontmatter name matches folder, description present and bounded.
const skillDirs = [join(root, "skills"), ...readdirSync(join(root, "plugins")).map((p) => join(root, "plugins", p, "skills"))].filter(existsSync);
for (const dir of skillDirs) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const fm = readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---/);
    if (!fm) {
      fail(`${rel(file)}: missing frontmatter`);
      continue;
    }
    const get = (k) => fm[1].match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1]?.trim();
    if (get("name") !== name) fail(`${rel(file)}: name must equal folder "${name}"`);
    const d = get("description") ?? "";
    if (!d || d.length > 1024) fail(`${rel(file)}: description must be 1..1024 chars`);
  }
}

// 5. Manifests are named "memcontext" and share one version.
const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
for (const [f, data] of parsed) {
  if (!/(plugin|gemini-extension|qwen-extension)\.json$/.test(f) || f.includes("marketplace")) continue;
  // npm-delivered plugins keep their own package identity and version line.
  if (/plugins[\\/](openclaw|opencode|hermes|amp)[\\/]/.test(f)) continue;
  if (data.name !== "memcontext") fail(`${rel(f)}: name must be "memcontext"`);
  if (data.version && data.version !== version) fail(`${rel(f)}: version ${data.version} != ${version}`);
}

// 6. Optional vendor validators.
if (process.argv.includes("--external")) {
  const tryRun = (label, cmd, args) => {
    try {
      execFileSync(cmd, args, { cwd: root, stdio: "pipe", timeout: 120_000 });
      console.log(`✓ ${label}`);
    } catch (e) {
      if (e.code === "ENOENT") console.log(`- ${label}: ${cmd} not installed`);
      else fail(`${label}: ${String(e.stdout ?? "").slice(-600)}${String(e.stderr ?? "").slice(-300)}`);
    }
  };
  tryRun("claude plugin validate (marketplace)", "claude", ["plugin", "validate", "."]);
  tryRun("claude plugin validate (plugin)", "claude", ["plugin", "validate", "./plugins/claude-code"]);
  tryRun("agy plugin validate --strict", "agy", ["plugin", "validate", "./plugins/antigravity", "--strict"]);
  tryRun("gemini extensions validate", "gemini", ["extensions", "validate", "./plugins/gemini"]);
}

if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join("\n"));
  process.exit(1);
}
console.log(`✓ ${jsonFiles.length} JSON files, marketplaces, hooks and skills are valid.`);
