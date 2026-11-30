import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { selectMany } from "./select.js";
import {
  clearCredentials,
  formatStatus,
  getAuthHeader,
  getStatus,
  loginWithBrowser,
  memcontextHome,
  paths,
  readJson,
  runHook,
  saveCredentials,
  VERSION,
  writeJson,
  type HookPayload,
} from "@memcontext/plugin-core";
import { findTarget, StepError, TARGETS, type InstallContext, type Target } from "./targets.js";

const DEFAULT_REPO = "CyberBoyAyush/memcontext-plugins";
const c = {
  bold: (s: string) => (process.stdout.isTTY ? `\u001b[1m${s}\u001b[22m` : s),
  dim: (s: string) => (process.stdout.isTTY ? `\u001b[2m${s}\u001b[22m` : s),
  green: (s: string) => (process.stdout.isTTY ? `\u001b[32m${s}\u001b[39m` : s),
  red: (s: string) => (process.stdout.isTTY ? `\u001b[31m${s}\u001b[39m` : s),
  yellow: (s: string) => (process.stdout.isTTY ? `\u001b[33m${s}\u001b[39m` : s),
  accent: (s: string) => (process.stdout.isTTY ? `\u001b[38;5;173m${s}\u001b[39m` : s),
};

interface Flags {
  _: string[];
  all: boolean;
  dryRun: boolean;
  yes: boolean;
  noLogin: boolean;
  json: boolean;
  only?: string;
  source?: string;
  apiKey?: string;
  tag?: string;
  noBrowser: boolean;
}

export function parseArgs(argv: string[]): Flags {
  const f: Flags = { _: [], all: false, dryRun: false, yes: false, noLogin: false, json: false, noBrowser: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const [key, inline] = a.startsWith("--") ? (a.split("=", 2) as [string, string | undefined]) : [a, undefined];
    const value = () => inline ?? argv[++i];
    switch (key) {
      case "--all":
        f.all = true;
        break;
      case "--dry-run":
        f.dryRun = true;
        break;
      case "-y":
      case "--yes":
        f.yes = true;
        break;
      case "--no-login":
        f.noLogin = true;
        break;
      case "--no-browser":
        f.noBrowser = true;
        break;
      case "--json":
        f.json = true;
        break;
      case "--only":
        f.only = value();
        break;
      case "--source":
        f.source = value();
        break;
      case "--api-key":
        f.apiKey = value();
        break;
      case "--tag":
        f.tag = value();
        break;
      default:
        f._.push(a);
    }
  }
  return f;
}

function assetsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "assets", "marketplace"), join(here, "..", "..", "..")]) {
    if (existsSync(join(candidate, ".claude-plugin", "marketplace.json"))) return candidate;
  }
  throw new Error("Bundled plugin files not found; reinstall memcontext-plugin.");
}

/** Copy the bundled marketplace to ~/.memcontext/marketplace so harnesses keep a stable local source. */
function syncLocalMarketplace(dryRun: boolean): string {
  const target = join(memcontextHome(), "marketplace");
  if (!dryRun) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    cpSync(assetsDir(), target, { recursive: true });
    writeJson(join(target, "VERSION.json"), { version: VERSION, installedAt: new Date().toISOString() }, 0o644);
  }
  return target;
}

function resolveSource(flags: Flags, dryRun: boolean): Pick<InstallContext, "source" | "sourceKind" | "assets"> {
  const s = flags.source ?? process.env.MEMCONTEXT_PLUGIN_SOURCE ?? "local";
  const assets = syncLocalMarketplace(dryRun);
  if (s === "local") return { sourceKind: "local", source: assets, assets };
  if (s === "github") return { sourceKind: "github", source: DEFAULT_REPO, assets };
  if (s.startsWith("github:")) return { sourceKind: "github", source: s.slice(7), assets };
  if (existsSync(s)) return { sourceKind: "local", source: s, assets: s };
  return { sourceKind: "github", source: s, assets };
}

async function confirm(question: string, def = true): Promise<boolean> {
  if (!process.stdin.isTTY) return def;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  rl.close();
  return answer ? answer.startsWith("y") : def;
}

function pickTargets(flags: Flags): { targets: Target[]; detected: Map<string, string> } {
  const detected = new Map<string, string>();
  for (const t of TARGETS) {
    const why = t.detect();
    if (why) detected.set(t.id, why);
  }
  if (flags.only) {
    const ids = flags.only.split(",").map((s) => s.trim()).filter(Boolean);
    const targets = ids.map((id) => {
      const t = findTarget(id);
      if (!t) throw new Error(`Unknown target "${id}". Run: memcontext-plugin list`);
      return t;
    });
    return { targets, detected };
  }
  return { targets: TARGETS.filter((t) => detected.has(t.id) || (flags.all && t.kind === "manual")), detected };
}

function recordInstall(id: string, ok: boolean): void {
  const state = readJson<Record<string, { version: string; at: string; ok: boolean }>>(paths.installs()) ?? {};
  state[id] = { version: VERSION, at: new Date().toISOString(), ok };
  writeJson(paths.installs(), state);
}

async function ensureLogin(flags: Flags): Promise<void> {
  if (flags.dryRun) {
    if (!(await getAuthHeader({ refresh: false }))) console.log(c.yellow("! Not signed in. Run: npx memcontext-plugin login"));
    return;
  }
  if (flags.apiKey) {
    saveCredentials({ type: "api_key", apiKey: flags.apiKey.trim() });
    console.log(c.green("✓ Saved MemContext API key"));
    return;
  }
  if (await getAuthHeader({ refresh: false })) return;
  if (flags.noLogin || flags.dryRun) {
    console.log(c.yellow("! Not signed in. Run: npx memcontext-plugin login"));
    return;
  }
  await login(flags);
}

async function login(flags: Flags): Promise<void> {
  if (flags.apiKey) {
    saveCredentials({ type: "api_key", apiKey: flags.apiKey.trim() });
    console.log(c.green("✓ Saved MemContext API key to ~/.memcontext/credentials.json"));
    return;
  }
  console.log(`${c.accent("◆")} Signing in to MemContext in your browser…`);
  await loginWithBrowser({
    openBrowser: !flags.noBrowser,
    onUrl: (url) => console.log(c.dim(`  If the browser did not open, visit:\n  ${url}`)),
  });
  console.log(c.green("✓ Connected. All MemContext plugins on this machine share this sign-in."));
}

async function install(flags: Flags, mode: "install" | "update"): Promise<number> {
  const picked = pickTargets(flags);
  const { detected } = picked;
  let { targets } = picked;
  console.log(`${c.accent("◆")} ${c.bold(`MemContext plugin v${VERSION}`)} ${c.dim(mode === "update" ? "update" : "installer")}\n`);
  if (!targets.length) {
    console.log("No supported AI apps detected. Use --only <id> to force one (see: memcontext-plugin list).");
    return 1;
  }
  const hint = (t: Target) => detected.get(t.id) ?? (t.kind === "manual" ? "manual steps" : "forced");
  // Interactive terminal: pick which apps to install into (all selected to start). Otherwise: the full list.
  if (!flags.yes && !flags.dryRun && !flags.only && process.stdin.isTTY && process.stdout.isTTY && mode === "install") {
    const chosen = await selectMany(
      c.bold(`Install MemContext into which apps?`),
      targets.map((t) => ({ id: t.id, label: t.label, hint: hint(t) })),
      { accent: c.accent, dim: c.dim, green: c.green },
    );
    if (!chosen) {
      console.log(c.dim("\nCancelled. Nothing was changed."));
      return 1;
    }
    if (!chosen.length) {
      console.log(c.dim("\nNo apps selected. Nothing was changed."));
      return 1;
    }
    targets = targets.filter((t) => chosen.includes(t.id));
    console.log();
  } else {
    for (const t of targets) console.log(`  ${detected.has(t.id) ? c.green("●") : c.yellow("○")} ${t.label.padEnd(26)} ${c.dim(hint(t))}`);
    console.log();
    if (!flags.yes && !flags.dryRun && !flags.only && !(await confirm(`Install MemContext into ${targets.length} app(s)?`))) return 1;
  }

  const ctx: InstallContext = { dryRun: flags.dryRun, npmTag: flags.tag ?? "latest", ...resolveSource(flags, flags.dryRun) };
  let failed = 0;
  const notes: string[] = [];
  for (const t of targets) {
    try {
      const res = await t.install(ctx);
      console.log(`${flags.dryRun ? c.dim("[plan]") : c.green("✓")} ${t.label}`);
      for (const s of res.steps) console.log(c.dim(`    ${s}`));
      for (const n of res.notes ?? []) notes.push(`${t.label}: ${n}`);
      if (!flags.dryRun) recordInstall(t.id, true);
    } catch (error) {
      failed++;
      console.log(`${c.red("✗")} ${t.label}: ${(error as Error).message}`);
      if (!(error instanceof StepError)) console.log(c.dim(String((error as Error).stack ?? "")));
      if (!flags.dryRun) recordInstall(t.id, false);
    }
  }
  console.log();
  await ensureLogin(flags);
  if (notes.length) {
    console.log(`\n${c.bold("Next steps")}`);
    for (const n of notes) console.log(`  • ${n}`);
  }
  return failed ? 2 : 0;
}

async function uninstall(flags: Flags): Promise<number> {
  const installed = readJson<Record<string, unknown>>(paths.installs()) ?? {};
  const targets = flags.only ? pickTargets(flags).targets : TARGETS.filter((t) => t.id in installed || (flags.all && t.detect()));
  if (!targets.length) {
    console.log("Nothing to uninstall. Use --only <id> or --all.");
    return 0;
  }
  const market = join(memcontextHome(), "marketplace");
  const ctx: InstallContext = { dryRun: flags.dryRun, npmTag: "latest", sourceKind: "local", source: market, assets: market };
  let failed = 0;
  for (const t of targets) {
    try {
      const res = await t.uninstall(ctx);
      console.log(`${flags.dryRun ? c.dim("[plan]") : c.green("✓")} removed from ${t.label}`);
      for (const s of res.steps) console.log(c.dim(`    ${s}`));
      if (!flags.dryRun) {
        delete installed[t.id];
        writeJson(paths.installs(), installed);
      }
    } catch (error) {
      failed++;
      console.log(`${c.red("✗")} ${t.label}: ${(error as Error).message}`);
    }
  }
  if (!flags.dryRun && !failed && Object.keys(installed).length === 0) {
    // Nothing left that uses them: remove the shared hook runner and bundled marketplace copy.
    rmSync(join(memcontextHome(), "bin"), { recursive: true, force: true });
    rmSync(market, { recursive: true, force: true });
    console.log(c.dim("  removed ~/.memcontext/bin and ~/.memcontext/marketplace (sign-in kept; run logout to remove it)"));
  }
  return failed ? 2 : 0;
}

function list(flags: Flags): number {
  const installed = readJson<Record<string, { version: string; ok: boolean }>>(paths.installs()) ?? {};
  const rows = TARGETS.map((t) => ({ id: t.id, label: t.label, kind: t.kind, detected: t.detect(), installed: installed[t.id]?.ok ? installed[t.id]?.version : undefined }));
  if (flags.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  console.log(c.bold("Supported apps\n"));
  for (const r of rows) {
    const mark = r.installed ? c.green("✓") : r.detected ? c.yellow("●") : c.dim("·");
    console.log(`  ${mark} ${r.id.padEnd(13)} ${r.label.padEnd(44)} ${c.dim(`${r.kind}${r.installed ? `, installed v${r.installed}` : r.detected ? ", detected" : ""}`)}`);
  }
  console.log(c.dim("\n  ✓ installed  ● detected  · not found"));
  return 0;
}

async function hook(flags: Flags): Promise<number> {
  const [, harness, event] = flags._;
  const raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  let input: HookPayload = {};
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed as HookPayload;
  } catch {
    input = {};
  }
  const res = await runHook(harness, event, input).catch(() => ({ stdout: "" }));
  if (res.stdout) process.stdout.write(`${res.stdout}\n`);
  return 0;
}

const HELP = `${c.bold("memcontext-plugin")} — MemContext memory for every AI coding agent

${c.bold("Usage")}
  npx memcontext-plugin install            Detect your AI apps, pick which ones, install MemContext
  npx memcontext-plugin install --only claude-code,cursor
  npx memcontext-plugin update             Re-install the latest plugin files everywhere
  npx memcontext-plugin login              Sign in (browser OAuth) — shared by every plugin
  npx memcontext-plugin login --api-key mc_…
  npx memcontext-plugin status             Check the connection and current project
  npx memcontext-plugin list               Show supported apps and what is installed
  npx memcontext-plugin uninstall [--all | --only <ids>]
  npx memcontext-plugin logout

${c.bold("Options")}
  --only <ids>      Comma-separated app ids (see list)
  --all             Include manual connector instructions
  --dry-run         Print every step without changing anything
  --source <s>      local (bundled, default) | github | github:<owner/repo> | <path>
  --tag <tag>       npm tag for npm-delivered plugins (default latest)
  --no-login        Skip the sign-in step
  -y, --yes         Do not ask for confirmation
`;

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const flags = parseArgs(argv);
  const cmd = flags._[0] ?? "help";
  try {
    switch (cmd) {
      case "install":
        return await install(flags, "install");
      case "update":
        return await install({ ...flags, yes: true }, "update");
      case "uninstall":
      case "remove":
        return await uninstall(flags);
      case "login":
        await login(flags);
        return 0;
      case "logout":
        clearCredentials();
        console.log("Signed out. Plugins stay installed but stop syncing until you log in again.");
        return 0;
      case "status": {
        const report = await getStatus();
        console.log(flags.json ? JSON.stringify(report, null, 2) : formatStatus(report));
        return report.connected ? 0 : 1;
      }
      case "list":
        return list(flags);
      case "hook":
        return await hook(flags);
      case "version":
      case "--version":
      case "-v":
        console.log(VERSION);
        return 0;
      default:
        console.log(HELP);
        return cmd === "help" || cmd === "--help" || cmd === "-h" ? 0 : 1;
    }
  } catch (error) {
    console.error(c.red(`✗ ${(error as Error).message}`));
    return 1;
  }
}
