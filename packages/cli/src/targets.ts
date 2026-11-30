import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mcpUrl, memcontextHome } from "@memcontext/plugin-core";
import { run, which, type RunResult } from "./run.js";
import { addToJsoncArray, ensureYamlChild, readJsonc, removeTomlBlock, removeYamlChild, setJsonc, toJson, type JsonValue } from "./edit.js";

export interface InstallContext {
  dryRun: boolean;
  /** "local": bundled copy in ~/.memcontext/marketplace. "github": owner/repo. */
  sourceKind: "local" | "github";
  /** Local marketplace root, or owner/repo. */
  source: string;
  /** npm dist-tag/version for npm-delivered plugins. */
  npmTag: string;
  /** Bundled marketplace copy (always local), used for files we place directly. */
  assets: string;
}

export interface StepResult {
  steps: string[];
  notes?: string[];
}

export interface Target {
  id: string;
  label: string;
  kind: "plugin" | "mcp" | "manual";
  /** Why it was detected, or null. */
  detect(): string | null;
  install(ctx: InstallContext): Promise<StepResult>;
  uninstall(ctx: InstallContext): Promise<StepResult>;
}

const HOME = () => process.env.MEMCONTEXT_TARGET_HOME || homedir();
const home = (...p: string[]) => join(HOME(), ...p);
const PLUGIN = "memcontext";
const MARKET = "memcontext";
const ID = `${PLUGIN}@${MARKET}`;
const NPM_OPENCODE = "opencode-memcontext";
const NPM_OPENCLAW = "openclaw-memcontext";

const detectAny = (cmds: string[], dirs: string[] = []): string | null => {
  for (const c of cmds) if (which(c)) return `${c} on PATH`;
  for (const d of dirs) if (existsSync(d)) return d.replace(HOME(), "~");
  return null;
};

class StepError extends Error {}

async function exec(ctx: InstallContext, steps: string[], cmd: string, args: string[], options: { okIf?: RegExp; timeoutMs?: number; input?: string } = {}): Promise<RunResult> {
  steps.push(`${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  if (ctx.dryRun) return { code: 0, stdout: "", stderr: "" };
  const r = await run(cmd, args, { timeoutMs: options.timeoutMs ?? 180_000, input: options.input });
  const out = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0 && !(options.okIf && options.okIf.test(out))) {
    throw new StepError(`${cmd} ${args[0] ?? ""} failed (${r.code}): ${out.trim().split("\n").slice(-4).join(" ").slice(0, 400)}`);
  }
  return r;
}

const codexHome = () => process.env.CODEX_HOME || home(".codex");

const CODEX_EVENTS: Array<[string, string, number, boolean?]> = [
  ["SessionStart", "session-start", 15],
  ["UserPromptSubmit", "prompt", 8],
  ["Stop", "stop", 30, true],
  ["PreCompact", "pre-compact", 30],
  ["PostCompact", "post-compact", 15],
  ["SessionEnd", "session-end", 3],
];

/** Copy the hook runner to ~/.memcontext/bin so user-level hook files have a stable path. */
function installRuntime(ctx: InstallContext, steps: string[]): string {
  const target = join(memcontextHome(), "bin", "hook.cjs");
  steps.push(`install hook runner -> ${target.replace(HOME(), "~")}`);
  if (!ctx.dryRun) {
    mkdirSync(join(memcontextHome(), "bin"), { recursive: true });
    cpSync(join(ctx.assets, "plugins", "claude-code", "dist", "hook.cjs"), target);
  }
  return target;
}

type HookEntry = { type: string; command: string; timeout?: number; async?: boolean };
type HookGroup = { matcher?: string; hooks: HookEntry[] };
/** Only entries we wrote: our runner path (or a memcontext path) plus "<harness> <event>" arguments. */
const isOurs = (h: HookEntry) =>
  typeof h.command === "string" &&
  (h.command.includes(join(memcontextHome(), "bin", "hook.cjs")) || /memcontext[^"]*hook\.cjs/i.test(h.command)) &&
  /\s[a-z-]+\s(session-start|prompt|stop|pre-compact|post-compact|session-end|post-tool)\s*$/.test(h.command);

/** Merge MemContext entries into a Claude-style hooks.json (Codex user layer), replacing older ones. */
export function writeClaudeStyleHooks(file: string, runtime: string, harness: string, events: Array<[string, string, number, boolean?]>): void {
  removeClaudeStyleHooks(file);
  const data = readJsonc(file) as { hooks?: Record<string, HookGroup[]> };
  const hooks: Record<string, HookGroup[]> = data.hooks ?? {};
  for (const [native, event, timeout, async] of events) {
    const entry: HookEntry = { type: "command", command: `node "${runtime}" ${harness} ${event}`, timeout, ...(async ? { async: true } : {}) };
    hooks[native] = [...(hooks[native] ?? []), { hooks: [entry] }];
  }
  setJsonc(file, ["hooks"], toJson(hooks));
}

export function removeClaudeStyleHooks(file: string): void {
  if (!existsSync(file)) return;
  const data = readJsonc(file) as { hooks?: Record<string, HookGroup[]> };
  if (!data.hooks) return;
  const next: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries(data.hooks)) {
    const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length);
    if (kept.length) next[event] = kept;
  }
  setJsonc(file, ["hooks"], toJson(next));
}

const ALREADY = /already|exists|is installed|up to date|registered/i;
const NOT_FOUND = /not found|not installed|no such|unknown|does not exist|not registered/i;

function local(ctx: InstallContext, ...p: string[]): string {
  return join(ctx.source, ...p);
}

const MARKER = ".memcontext-plugin";

/** Copy a bundled plugin folder. Never replaces a folder of the same name that we did not create. */
function copyDir(ctx: InstallContext, steps: string[], from: string, to: string): void {
  steps.push(`copy ${from.replace(HOME(), "~")} -> ${to.replace(HOME(), "~")}`);
  if (ctx.dryRun) return;
  if (!existsSync(from)) throw new StepError(`missing bundled plugin files: ${from}`);
  if (existsSync(to) && !existsSync(join(to, MARKER))) throw new StepError(`${to} exists and was not installed by memcontext-plugin; remove it or install manually`);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(join(to, ".."), { recursive: true });
  cpSync(from, to, { recursive: true });
  writeFileSync(join(to, MARKER), "installed by memcontext-plugin; safe to delete with: npx memcontext-plugin uninstall\n");
}

/** Remove a folder only if we created it. */
function removeOwnedDir(dir: string): void {
  if (existsSync(join(dir, MARKER))) rmSync(dir, { recursive: true, force: true });
}

function editStep(ctx: InstallContext, steps: string[], label: string, fn: () => unknown): void {
  steps.push(label);
  if (!ctx.dryRun) fn();
}

/** Marketplace-based harnesses (Claude Code style CLIs). */
function marketplaceTarget(opts: {
  id: string;
  label: string;
  cmd: string;
  dirs: string[];
  add: (src: string) => string[];
  update: string[];
  install: string[];
  /** Command that refreshes an already-installed plugin (install alone reports "already installed"). */
  upgrade?: string[];
  uninstall: string[];
  remove: string[];
  note?: string;
}): Target {
  return {
    id: opts.id,
    label: opts.label,
    kind: "plugin",
    detect: () => detectAny([opts.cmd], opts.dirs),
    async install(ctx) {
      const steps: string[] = [];
      const add = await exec(ctx, steps, opts.cmd, opts.add(ctx.source), { okIf: ALREADY });
      if (ALREADY.test(`${add.stdout}${add.stderr}`)) await exec(ctx, steps, opts.cmd, opts.update, { okIf: ALREADY });
      const inst = await exec(ctx, steps, opts.cmd, opts.install, { okIf: ALREADY });
      if (opts.upgrade && ctx.dryRun) steps.push(`(if already installed) ${opts.cmd} ${opts.upgrade.join(" ")}`);
      else if (opts.upgrade && ALREADY.test(`${inst.stdout}${inst.stderr}`)) await exec(ctx, steps, opts.cmd, opts.upgrade, { okIf: /.*/ });
      return { steps, notes: opts.note ? [opts.note] : [] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, opts.cmd, opts.uninstall, { okIf: NOT_FOUND });
      await exec(ctx, steps, opts.cmd, opts.remove, { okIf: NOT_FOUND });
      return { steps };
    },
  };
}

function mcpJsonTarget(opts: { id: string; label: string; detect: () => string | null; file: () => string; path: string[]; value: () => Record<string, string | boolean | string[]>; note?: string }): Target {
  return {
    id: opts.id,
    label: opts.label,
    kind: "mcp",
    detect: opts.detect,
    async install(ctx) {
      const steps: string[] = [];
      const existing = getAt(readJsonc(opts.file()), [...opts.path, "memcontext"]);
      if (existing !== undefined && !isOurMcpEntry(existing)) {
        return { steps, notes: [`Kept your existing "memcontext" server in ${opts.file().replace(HOME(), "~")} (not replaced).`] };
      }
      editStep(ctx, steps, `set ${[...opts.path, "memcontext"].join(".")} in ${opts.file().replace(HOME(), "~")}`, () => setJsonc(opts.file(), [...opts.path, "memcontext"], opts.value()));
      return { steps, notes: [opts.note ?? "Open the app and sign in to MemContext when it asks (OAuth)."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      const existing = getAt(readJsonc(opts.file()), [...opts.path, "memcontext"]);
      if (existing === undefined || !isOurMcpEntry(existing)) return { steps };
      editStep(ctx, steps, `remove ${[...opts.path, "memcontext"].join(".")} from ${opts.file().replace(HOME(), "~")}`, () => setJsonc(opts.file(), [...opts.path, "memcontext"], undefined));
      return { steps };
    },
  };
}

type Json = ReturnType<typeof readJsonc>[string];
function getAt(data: ReturnType<typeof readJsonc>, path: string[]): Json | undefined {
  let node: Json | undefined = data;
  for (const k of path) node = node && typeof node === "object" && !Array.isArray(node) ? node[k] : undefined;
  return node;
}

/** Entries we wrote: exactly our shape (MemContext URL, transport type, enabled) and nothing the user added. */
const OUR_KEYS = new Set(["url", "serverUrl", "uri", "httpUrl", "type", "disabled"]);
function isOurMcpEntry(value: Json): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const url = value.url ?? value.serverUrl ?? value.uri ?? value.httpUrl;
  if (url !== mcpUrl()) return false;
  if (value.disabled === true) return false; // the user turned it off on purpose
  return Object.keys(value).every((k) => OUR_KEYS.has(k));
}

/** Set our MCP entry unless a different user-owned "memcontext" entry exists. Returns false when kept. */
function setOwnedMcp(file: string, path: string[], value: Record<string, string | boolean>): boolean {
  const existing = getAt(readJsonc(file), path);
  if (existing !== undefined && !isOurMcpEntry(existing)) return false;
  setJsonc(file, path, value);
  return true;
}

function removeOwnedMcp(file: string, path: string[]): void {
  const existing = getAt(readJsonc(file), path);
  if (existing !== undefined && isOurMcpEntry(existing)) setJsonc(file, path, undefined);
}

function vscodeUserDir(): string {
  if (process.platform === "darwin") return home("Library", "Application Support", "Code", "User");
  if (process.platform === "win32") return join(process.env.APPDATA ?? home("AppData", "Roaming"), "Code", "User");
  return home(".config", "Code", "User");
}

function openCodeConfigFile(dir: string, base: string): string {
  for (const name of [`${base}.jsonc`, `${base}.json`]) if (existsSync(join(dir, name))) return join(dir, name);
  return join(dir, `${base}.json`);
}

/** Every existing config file of that base name (OpenCode loads both, .jsonc last). */
function openCodeConfigFiles(dir: string, base: string): string[] {
  return [`${base}.json`, `${base}.jsonc`].map((n) => join(dir, n)).filter((f) => existsSync(f));
}

/** OpenCode V2 uses "plugins"; V1 and Kilo use "plugin". */
function pluginKey(file: string, fallback: "plugin" | "plugins"): "plugin" | "plugins" {
  const data = readJsonc(file);
  if (Array.isArray(data.plugins)) return "plugins";
  if (Array.isArray(data.plugin)) return "plugin";
  return fallback;
}

/** The package spec of an OpenCode plugin entry: "pkg@x", ["pkg@x", {…}] or { name|package|module: "pkg@x", … }. */
function entrySpec(entry: JsonValue | undefined): string | undefined {
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) return typeof entry[0] === "string" ? entry[0] : undefined;
  if (entry && typeof entry === "object") {
    const field = specField(entry);
    const v = entry[field];
    return typeof v === "string" ? v : undefined;
  }
  return undefined;
}

const isOurSpec = (v: JsonValue | undefined) => typeof v === "string" && (v === NPM_OPENCODE || v.startsWith(`${NPM_OPENCODE}@`));

/** The field holding the package spec: OpenCode reads `package` (then `module`/`plugin`/`spec`); `name` is only a fallback label. */
function specField(entry: { [key: string]: JsonValue }): string {
  const fields = ["package", "module", "plugin", "spec", "name"];
  return fields.find((k) => isOurSpec(entry[k])) ?? fields.find((k) => typeof entry[k] === "string") ?? "package";
}

function npmConfigTarget(opts: { id: string; label: string; cmd: string; dir: () => string; base: string; defaultKey: () => "plugin" | "plugins" }): Target {
  const matches = (v: string) => v === NPM_OPENCODE || v.startsWith(`${NPM_OPENCODE}@`);
  return {
    id: opts.id,
    label: opts.label,
    kind: "plugin",
    detect: () => detectAny([opts.cmd], [opts.dir()]),
    async install(ctx) {
      const steps: string[] = [];
      const file = openCodeConfigFile(opts.dir(), opts.base);
      const key = pluginKey(file, opts.defaultKey());
      const spec = ctx.npmTag === "latest" ? `${NPM_OPENCODE}@latest` : `${NPM_OPENCODE}@${ctx.npmTag}`;
      editStep(ctx, steps, `set "${spec}" in ${key} of ${file.replace(HOME(), "~")} (existing options kept)`, () => {
        // An existing entry (a bare spec, a [spec, options] tuple or an object with options) is updated in
        // place, keeping the user's options (e.g. capture: false); only a missing one is appended.
        // Every config file OpenCode loads (.json and .jsonc) and both keys are searched: existing entries,
        // wherever they are, are updated in place (their options kept); a new one is added only if none exists.
        const found: Array<{ f: string; k: string; idx: number; entry: JsonValue }> = [];
        for (const f of openCodeConfigFiles(opts.dir(), opts.base)) {
          for (const k of ["plugins", "plugin"]) {
            const list = getAt(readJsonc(f), [k]);
            if (Array.isArray(list)) list.forEach((entry, idx) => matches(entrySpec(entry) ?? "") && found.push({ f, k, idx, entry }));
          }
        }
        if (!found.length) {
          addToJsoncArray(file, [key], spec, matches);
          return;
        }
        // Several declarations: which one's options win depends on OpenCode's merge rules, so changing any of
        // them could flip an opt-out. Leave them exactly as they are.
        if (found.length > 1) {
          steps.push(`left ${found.length} existing ${NPM_OPENCODE} entries unchanged (remove duplicates, then re-run to update)`);
          return;
        }
        const only = found[0];
        if (!only) return;
        const { f, k, idx, entry } = only;
        if (typeof entry === "string") setJsonc(f, [k, idx], spec);
        else if (Array.isArray(entry)) setJsonc(f, [k, idx, 0], spec);
        else if (entry && typeof entry === "object") setJsonc(f, [k, idx, specField(entry)], spec);
      });
      return { steps, notes: ["The plugin registers the MemContext MCP server itself. Restart the app; it signs in to MemContext tools on first use."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      const file = openCodeConfigFile(opts.dir(), opts.base);
      editStep(ctx, steps, `remove ${NPM_OPENCODE} from ${file.replace(HOME(), "~")}`, () => {
        for (const f of openCodeConfigFiles(opts.dir(), opts.base)) {
          for (const key of ["plugins", "plugin"]) {
            const list = getAt(readJsonc(f), [key]);
            if (!Array.isArray(list)) continue;
            // Rewrite the filtered array (removing by index can corrupt a one-line array in jsonc-parser).
            if (list.some((e) => matches(entrySpec(e) ?? ""))) setJsonc(f, [key], list.filter((e) => !matches(entrySpec(e) ?? "")));
          }
        }
      });
      return { steps };
    },
  };
}

export const TARGETS: Target[] = [
  marketplaceTarget({
    id: "claude-code",
    label: "Claude Code",
    cmd: "claude",
    dirs: [home(".claude")],
    add: (src) => ["plugin", "marketplace", "add", src],
    update: ["plugin", "marketplace", "update", MARKET],
    install: ["plugin", "install", ID, "--scope", "user"],
    upgrade: ["plugin", "update", ID],
    uninstall: ["plugin", "uninstall", ID],
    remove: ["plugin", "marketplace", "remove", MARKET],
    note: "In Claude Code run /mcp → memcontext → Authenticate once to enable the MemContext tools.",
  }),
  {
    id: "codex",
    label: "Codex",
    kind: "plugin",
    detect: () => detectAny(["codex"], [codexHome()]),
    async install(ctx) {
      const steps: string[] = [];
      // Plugin = skills + MCP server. Codex CLI does not run plugin-bundled hooks, so lifecycle
      // hooks go in the user hooks.json (the documented, always-loaded layer).
      const add = await exec(ctx, steps, "codex", ["plugin", "marketplace", "add", ctx.source], { okIf: ALREADY });
      if (ALREADY.test(`${add.stdout}${add.stderr}`)) await exec(ctx, steps, "codex", ["plugin", "marketplace", "upgrade", MARKET], { okIf: /.*/ });
      await exec(ctx, steps, "codex", ["plugin", "add", ID], { okIf: ALREADY });
      const runtime = installRuntime(ctx, steps);
      editStep(ctx, steps, `add MemContext hooks to ${join(codexHome(), "hooks.json").replace(HOME(), "~")}`, () => writeClaudeStyleHooks(join(codexHome(), "hooks.json"), runtime, "codex", CODEX_EVENTS));
      return { steps, notes: ["Open Codex once and trust the MemContext hooks in /hooks. Sign in to the MemContext MCP server when prompted (or: codex mcp login memcontext)."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "remove MemContext hooks from hooks.json", () => removeClaudeStyleHooks(join(codexHome(), "hooks.json")));
      await exec(ctx, steps, "codex", ["plugin", "remove", ID], { okIf: /.*/ });
      editStep(ctx, steps, `remove [plugins."${ID}"] from config.toml`, () => removeTomlBlock(join(codexHome(), "config.toml"), `[plugins."${ID}"]`));
      await exec(ctx, steps, "codex", ["plugin", "marketplace", "remove", MARKET], { okIf: /.*/ });
      return { steps };
    },
  },
  {
    id: "cursor",
    label: "Cursor",
    kind: "plugin",
    detect: () => detectAny(["cursor", "cursor-agent"], [home(".cursor")]),
    async install(ctx) {
      const steps: string[] = [];
      if (ctx.sourceKind === "github") {
        return { steps, notes: [`In Cursor: Customize → Plugins → From GitHub Repository → https://github.com/${ctx.source}`] };
      }
      copyDir(ctx, steps, join(ctx.assets, "plugins", "cursor"), home(".cursor", "plugins", "local", PLUGIN));
      return { steps, notes: ["Restart Cursor (or Developer: Reload Window). Approve the MemContext MCP server and sign in when asked."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "remove ~/.cursor/plugins/local/memcontext", () => removeOwnedDir(home(".cursor", "plugins", "local", PLUGIN)));
      return { steps };
    },
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    kind: "plugin",
    detect: () => detectAny(["gemini"], [home(".gemini", "extensions")]),
    async install(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "gemini", ["extensions", "uninstall", PLUGIN], { okIf: /.*/ });
      const src = ctx.sourceKind === "github" ? `https://github.com/${ctx.source}` : local(ctx, "plugins", "gemini");
      const args = ["extensions", "install", src, "--consent", "--skip-settings", ...(ctx.sourceKind === "github" ? ["--ref", "gemini", "--auto-update"] : [])];
      // Gemini asks to trust the extension folder even with --consent; the user already chose to install.
      await exec(ctx, steps, "gemini", args, { input: "y\n" });
      return { steps, notes: ["Gemini CLI signs in to the MemContext MCP server on first use (/mcp auth memcontext)."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "gemini", ["extensions", "uninstall", PLUGIN], { okIf: /.*/ });
      return { steps };
    },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    kind: "plugin",
    detect: () => detectAny(["agy"], [home(".gemini", "antigravity-cli")]),
    async install(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "agy", ["plugin", "uninstall", PLUGIN], { okIf: /.*/ });
      const src = ctx.sourceKind === "github" ? `https://github.com/${ctx.source}/tree/main/plugins/antigravity` : local(ctx, "plugins", "antigravity");
      await exec(ctx, steps, "agy", ["plugin", "install", src]);
      return { steps, notes: ["Antigravity signs in to the MemContext MCP server on first use."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "agy", ["plugin", "uninstall", PLUGIN], { okIf: /.*/ });
      return { steps };
    },
  },
  marketplaceTarget({
    id: "grok",
    label: "Grok Build",
    cmd: "grok",
    dirs: [home(".grok")],
    add: (src) => ["plugin", "marketplace", "add", src],
    update: ["plugin", "marketplace", "update", MARKET],
    install: ["plugin", "install", ID, "--trust"],
    upgrade: ["plugin", "update", ID],
    uninstall: ["plugin", "uninstall", ID],
    remove: ["plugin", "marketplace", "remove", MARKET],
    note: "Grok hooks capture the conversation; memory reaches the model through the MemContext skill + MCP tools (sign in on first use with /mcps).",
  }),
  marketplaceTarget({
    id: "factory",
    label: "Factory Droid",
    cmd: "droid",
    dirs: [home(".factory")],
    add: (src) => ["plugin", "marketplace", "add", src],
    update: ["plugin", "marketplace", "update", MARKET],
    install: ["plugin", "install", ID, "--scope", "user"],
    upgrade: ["plugin", "update", ID],
    uninstall: ["plugin", "uninstall", ID],
    remove: ["plugin", "marketplace", "remove", MARKET],
  }),
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    kind: "plugin",
    detect: () => detectAny(["copilot"], [home(".copilot")]),
    async install(ctx) {
      const steps: string[] = [];
      const src = ctx.sourceKind === "github" ? `${ctx.source}:plugins/copilot` : local(ctx, "plugins", "copilot");
      const r = await exec(ctx, steps, "copilot", ["plugin", "install", src], { okIf: ALREADY });
      if (ctx.dryRun) steps.push(`(if already installed) copilot plugin update ${PLUGIN}`);
      else if (ALREADY.test(`${r.stdout}${r.stderr}`)) await exec(ctx, steps, "copilot", ["plugin", "update", PLUGIN], { okIf: /.*/ });
      return { steps };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "copilot", ["plugin", "uninstall", PLUGIN], { okIf: NOT_FOUND });
      return { steps };
    },
  },
  {
    id: "devin",
    label: "Devin CLI / Desktop",
    kind: "plugin",
    detect: () => detectAny(["devin"], [home(".config", "devin")]),
    async install(ctx) {
      const steps: string[] = [];
      const args = ctx.sourceKind === "github" ? ["plugins", "install", `${ctx.source}#plugins/devin`] : ["plugins", "install", "--local", local(ctx, "plugins", "devin")];
      const r = await exec(ctx, steps, "devin", args, { okIf: ALREADY });
      if (ctx.dryRun) steps.push(`(if already installed) devin plugins update ${PLUGIN}`);
      else if (ALREADY.test(`${r.stdout}${r.stderr}`)) await exec(ctx, steps, "devin", ["plugins", "update", PLUGIN], { okIf: /.*/ });
      return { steps };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "devin", ["plugins", "uninstall", PLUGIN], { okIf: NOT_FOUND });
      return { steps };
    },
  },
  {
    id: "augment",
    label: "Augment (Auggie)",
    kind: "plugin",
    detect: () => detectAny(["auggie"], [home(".augment")]),
    async install(ctx) {
      const steps: string[] = [];
      const add = await exec(ctx, steps, "auggie", ["plugin", "marketplace", "add", ctx.source], { okIf: ALREADY });
      if (ALREADY.test(`${add.stdout}${add.stderr}`)) await exec(ctx, steps, "auggie", ["plugin", "marketplace", "update", MARKET], { okIf: /.*/ });
      editStep(ctx, steps, `enable ${ID} in ~/.augment/settings.json`, () => setJsonc(home(".augment", "settings.json"), ["enabledPlugins", ID], true));
      return { steps };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, `disable ${ID} in ~/.augment/settings.json`, () => setJsonc(home(".augment", "settings.json"), ["enabledPlugins", ID], undefined));
      await exec(ctx, steps, "auggie", ["plugin", "marketplace", "remove", MARKET], { okIf: NOT_FOUND });
      return { steps };
    },
  },
  npmConfigTarget({
    id: "opencode",
    label: "OpenCode",
    cmd: "opencode",
    dir: () => home(".config", "opencode"),
    base: "opencode",
    // OpenCode 2.x reads "plugins"; pluginKey() keeps an existing V1 "plugin" array.
    defaultKey: () => "plugins",
  }),
  npmConfigTarget({
    id: "kilo",
    label: "Kilo Code",
    cmd: "kilo",
    dir: () => home(".config", "kilo"),
    base: "kilo",
    defaultKey: () => "plugin",
  }),
  {
    id: "openclaw",
    label: "OpenClaw",
    kind: "plugin",
    detect: () => detectAny(["openclaw"], [home(".openclaw")]),
    async install(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "openclaw", ["plugins", "install", ctx.npmTag === "latest" ? NPM_OPENCLAW : `${NPM_OPENCLAW}@${ctx.npmTag}`], { okIf: ALREADY });
      // Capture needs OpenClaw's conversation-hook grant, which only the interactive setup requests.
      return { steps, notes: ["Finish in OpenClaw: run `openclaw memcontext setup` (signs in and grants the conversation hooks; capture stays off until then)."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "openclaw", ["plugins", "uninstall", NPM_OPENCLAW], { okIf: NOT_FOUND });
      return { steps };
    },
  },
  {
    id: "hermes",
    label: "Hermes Agent",
    kind: "plugin",
    detect: () => detectAny(["hermes"], [home(".hermes")]),
    async install(ctx) {
      const steps: string[] = [];
      if (ctx.sourceKind === "github") await exec(ctx, steps, "hermes", ["plugins", "install", `${ctx.source}/plugins/hermes`, "--enable"], { okIf: ALREADY });
      else {
        copyDir(ctx, steps, join(ctx.assets, "plugins", "hermes"), home(".hermes", "plugins", PLUGIN));
        await exec(ctx, steps, "hermes", ["plugins", "enable", PLUGIN], { okIf: ALREADY });
      }
      editStep(ctx, steps, "add mcp_servers.memcontext to ~/.hermes/config.yaml", () =>
        ensureYamlChild(home(".hermes", "config.yaml"), "mcp_servers", "memcontext", `memcontext:\n  url: "${mcpUrl()}"\n  auth: oauth`),
      );
      return {
        steps,
        notes: [
          "Run: hermes mcp login memcontext",
          "Hermes shows MCP tools in every chat, including messaging gateways. If other people can message your Hermes, remove mcp_servers.memcontext from ~/.hermes/config.yaml (the plugin's own memory hooks already stay off in gateway chats).",
        ],
      };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "hermes", ["plugins", "disable", PLUGIN], { okIf: /.*/ });
      editStep(ctx, steps, "remove ~/.hermes/plugins/memcontext and mcp_servers.memcontext", () => {
        removeOwnedDir(home(".hermes", "plugins", PLUGIN));
        removeYamlChild(home(".hermes", "config.yaml"), "mcp_servers", "memcontext", mcpUrl());
      });
      return { steps };
    },
  },
  {
    id: "amp",
    label: "Amp",
    kind: "plugin",
    detect: () => detectAny(["amp"], [home(".config", "amp")]),
    async install(ctx) {
      const steps: string[] = [];
      const dist = join(ctx.assets, "plugins", "amp", "dist");
      const file = existsSync(dist) ? readdirSync(dist).find((f) => /^index\.(js|mjs)$/.test(f)) : undefined;
      copyDir(ctx, steps, dist, home(".config", "amp", "plugins", "memcontext"));
      if (file) steps.push(`plugin entry: ~/.config/amp/plugins/memcontext/${file}`);
      editStep(ctx, steps, "set amp.mcpServers.memcontext in ~/.config/amp/settings.json", () =>
        setOwnedMcp(home(".config", "amp", "settings.json"), ["amp.mcpServers", "memcontext"], { url: mcpUrl() }),
      );
      return { steps, notes: ["Amp signs in to the MemContext MCP server when it starts (OAuth)."] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "remove ~/.config/amp/plugins/memcontext and amp.mcpServers.memcontext", () => {
        removeOwnedDir(home(".config", "amp", "plugins", "memcontext"));
        removeOwnedMcp(home(".config", "amp", "settings.json"), ["amp.mcpServers", "memcontext"]);
      });
      return { steps };
    },
  },
  {
    id: "qwen-code",
    label: "Qwen Code",
    kind: "plugin",
    detect: () => detectAny(["qwen"], [home(".qwen")]),
    async install(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "qwen", ["extensions", "uninstall", PLUGIN], { okIf: /.*/ });
      // Without consent Qwen asks "Do you want to continue?", aborts on closed stdin and still exits 0.
      await exec(ctx, steps, "qwen", ["extensions", "install", ctx.sourceKind === "github" ? `${ctx.source}` : local(ctx, "plugins", "qwen"), "--consent"], { input: "y\n" });
      return { steps };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      await exec(ctx, steps, "qwen", ["extensions", "uninstall", PLUGIN], { okIf: /.*/ });
      return { steps };
    },
  },
  {
    id: "kiro",
    label: "Kiro",
    kind: "mcp",
    detect: () => detectAny(["kiro", "kiro-cli"], [home(".kiro")]),
    async install(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "set mcpServers.memcontext in ~/.kiro/settings/mcp.json", () => setOwnedMcp(home(".kiro", "settings", "mcp.json"), ["mcpServers", "memcontext"], { url: mcpUrl() }));
      copyDir(ctx, steps, join(ctx.assets, "plugins", "kiro"), home(".kiro", "powers", "memcontext"));
      return { steps, notes: [`For the full Power: Kiro → Powers → Add Custom Power → Import from ${ctx.sourceKind === "github" ? `https://github.com/${ctx.source}/tree/main/plugins/kiro` : "~/.kiro/powers/memcontext"}`] };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "remove mcpServers.memcontext and ~/.kiro/powers/memcontext", () => {
        removeOwnedMcp(home(".kiro", "settings", "mcp.json"), ["mcpServers", "memcontext"]);
        removeOwnedDir(home(".kiro", "powers", "memcontext"));
      });
      return { steps };
    },
  },
  mcpJsonTarget({
    id: "vscode",
    label: "VS Code (Copilot Chat)",
    detect: () => (existsSync(vscodeUserDir()) ? vscodeUserDir().replace(HOME(), "~") : null),
    file: () => join(vscodeUserDir(), "mcp.json"),
    path: ["servers"],
    value: () => ({ type: "http", url: mcpUrl() }),
  }),
  mcpJsonTarget({
    id: "zed",
    label: "Zed",
    detect: () => detectAny(["zed"], [home(".config", "zed")]),
    file: () => home(".config", "zed", "settings.json"),
    path: ["context_servers"],
    value: () => ({ url: mcpUrl() }),
  }),
  mcpJsonTarget({
    id: "warp",
    label: "Warp",
    detect: () => detectAny([], [home(".warp")]),
    file: () => home(".warp", ".mcp.json"),
    path: ["mcpServers"],
    value: () => ({ url: mcpUrl() }),
  }),
  mcpJsonTarget({
    id: "cline",
    label: "Cline",
    detect: () => detectAny(["cline"], [home(".cline")]),
    file: () => home(".cline", "data", "settings", "cline_mcp_settings.json"),
    path: ["mcpServers"],
    value: () => ({ type: "streamableHttp", url: mcpUrl(), disabled: false }),
  }),
  mcpJsonTarget({
    id: "windsurf",
    label: "Windsurf",
    detect: () => detectAny(["windsurf"], [home(".codeium", "windsurf")]),
    file: () => home(".codeium", "windsurf", "mcp_config.json"),
    path: ["mcpServers"],
    value: () => ({ serverUrl: mcpUrl() }),
  }),
  {
    id: "goose",
    label: "Goose",
    kind: "mcp",
    detect: () => detectAny(["goose"], [home(".config", "goose")]),
    async install(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "add extensions.memcontext to ~/.config/goose/config.yaml", () =>
        ensureYamlChild(
          home(".config", "goose", "config.yaml"),
          "extensions",
          "memcontext",
          `memcontext:\n  name: MemContext\n  type: streamable_http\n  uri: ${mcpUrl()}\n  enabled: true\n  timeout: 300`,
        ),
      );
      return { steps };
    },
    async uninstall(ctx) {
      const steps: string[] = [];
      editStep(ctx, steps, "remove extensions.memcontext from ~/.config/goose/config.yaml", () => removeYamlChild(home(".config", "goose", "config.yaml"), "extensions", "memcontext", mcpUrl()));
      return { steps };
    },
  },
  {
    id: "connectors",
    label: "Claude.ai / Claude Desktop / ChatGPT / Gemini (web)",
    kind: "manual",
    detect: () => null,
    async install() {
      return {
        steps: [],
        notes: [
          `Claude: Settings → Connectors → Add custom connector → ${mcpUrl()}`,
          `ChatGPT: Settings → Apps & Connectors → Create → MCP server URL ${mcpUrl()} (OAuth)`,
          `Gemini: Settings → Connected Apps → Custom apps → ${mcpUrl()}`,
        ],
      };
    },
    async uninstall() {
      return { steps: [], notes: ["Remove the MemContext connector in each app's settings."] };
    },
  },
];

export { StepError };

export function findTarget(id: string): Target | undefined {
  const alias: Record<string, string> = { claude: "claude-code", gemini: "gemini-cli", agy: "antigravity", droid: "factory", auggie: "augment", qwen: "qwen-code", "open-code": "opencode", code: "vscode" };
  const key = alias[id] ?? id;
  return TARGETS.find((t) => t.id === key);
}
