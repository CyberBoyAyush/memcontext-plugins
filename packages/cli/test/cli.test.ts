import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addToJsoncArray, removeFromJsoncArray, ensureTomlBlock, ensureYamlChild, readJsonc, removeTomlBlock, removeYamlChild, setJsonc } from "../src/edit.js";
import { parseArgs } from "../src/cli.js";
import { findTarget, removeClaudeStyleHooks, TARGETS, writeClaudeStyleHooks, type InstallContext } from "../src/targets.js";

const root = join(__dirname, "..", "..", "..");
let home = "";
let ctx: InstallContext;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mc-target-home-"));
  process.env.MEMCONTEXT_TARGET_HOME = home;
  ctx = { dryRun: false, sourceKind: "local", source: root, npmTag: "latest", assets: root };
});

describe("config editing", () => {
  it("edits JSONC without losing comments and is idempotent", () => {
    const f = join(home, "opencode.jsonc");
    writeFileSync(f, `{\n  // my comment\n  "plugins": ["zenox@latest"],\n}\n`);
    expect(addToJsoncArray(f, ["plugins"], "opencode-memcontext@latest", (v) => v.startsWith("opencode-memcontext"))).toBe(true);
    expect(addToJsoncArray(f, ["plugins"], "opencode-memcontext@latest", (v) => v.startsWith("opencode-memcontext"))).toBe(false);
    const text = readFileSync(f, "utf8");
    expect(text).toContain("// my comment");
    expect(readJsonc(f).plugins).toEqual(["zenox@latest", "opencode-memcontext@latest"]);
    expect(existsSync(`${f}.memcontext-backup`)).toBe(true);
    setJsonc(f, ["mcp", "servers", "memcontext"], { type: "remote", url: "u" });
    expect(readJsonc(f).mcp).toEqual({ servers: { memcontext: { type: "remote", url: "u" } } });
  });

  it("removes the last element of a one-line array without corrupting the file", () => {
    const f = join(home, "oc.jsonc");
    for (const [before, after] of [
      ['{ "plugins": ["x", "opencode-memcontext@latest"] }\n', ["x"]],
      ['{ "plugins": ["x", ["opencode-memcontext@latest", { "capture": false }]] }\n', ["x"]],
    ] as const) {
      writeFileSync(f, before);
      const list = readJsonc(f).plugins;
      if (Array.isArray(list)) setJsonc(f, ["plugins"], list.filter((e) => !(typeof e === "string" ? e : Array.isArray(e) ? e[0] : "")?.toString().startsWith("opencode-memcontext")));
      expect(readJsonc(f).plugins).toEqual(after);
    }
    writeFileSync(f, '{ "plugin": ["x", "opencode-memcontext@latest"] }\n');
    expect(removeFromJsoncArray(f, ["plugin"], (v) => v.startsWith("opencode-memcontext"))).toBe(true);
    expect(readJsonc(f).plugin).toEqual(["x"]);
  });

  it("appends and removes TOML tables", () => {
    const f = join(home, "config.toml");
    writeFileSync(f, `model = "gpt"\n\n[mcp_servers.x]\nurl = "a"\n`);
    expect(ensureTomlBlock(f, `[plugins."memcontext@memcontext"]`, "enabled = true")).toBe(true);
    expect(ensureTomlBlock(f, `[plugins."memcontext@memcontext"]`, "enabled = true")).toBe(false);
    expect(readFileSync(f, "utf8")).toContain(`[plugins."memcontext@memcontext"]\nenabled = true`);
    expect(removeTomlBlock(f, `[plugins."memcontext@memcontext"]`)).toBe(true);
    expect(readFileSync(f, "utf8")).not.toContain("memcontext");
    expect(readFileSync(f, "utf8")).toContain("[mcp_servers.x]");
    // A header-looking line inside a multi-line string is content, not a table.
    writeFileSync(f, 'note = """\n[plugins."memcontext@memcontext"]\n"""\n[plugins."memcontext@memcontext"]\nenabled = true\n[other]\nx = 1\n');
    expect(removeTomlBlock(f, `[plugins."memcontext@memcontext"]`)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe('note = """\n[plugins."memcontext@memcontext"]\n"""\n[other]\nx = 1\n');
    // A nested array element on its own line is a value, not a table header.
    writeFileSync(f, 'x = [\n[plugins."memcontext@memcontext"],\n]\n[plugins."memcontext@memcontext"]\nenabled = true\n');
    expect(removeTomlBlock(f, `[plugins."memcontext@memcontext"]`)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe('x = [\n[plugins."memcontext@memcontext"],\n]\n');
    // A comment mentioning """ is not a string delimiter.
    const tricky = '# see """ docs\nnote = """\n[plugins."memcontext@memcontext"]\n"""\n[plugins."memcontext@memcontext"]\nenabled = true\n';
    writeFileSync(f, tricky);
    expect(removeTomlBlock(f, `[plugins."memcontext@memcontext"]`)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe('# see """ docs\nnote = """\n[plugins."memcontext@memcontext"]\n"""\n');
  });

  it("inserts and removes YAML children under an existing key", () => {
    const f = join(home, "config.yaml");
    writeFileSync(f, `# goose\nextensions:\n  developer:\n    enabled: true\nGOOSE_MODEL: x\n`);
    expect(ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  type: streamable_http\n  uri: https://m")).toBe(true);
    expect(ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  type: x")).toBe(false);
    const text = readFileSync(f, "utf8");
    expect(text).toContain("  memcontext:\n    type: streamable_http");
    expect(text).toContain("  developer:\n    enabled: true");
    expect(removeYamlChild(f, "extensions", "memcontext")).toBe(true);
    expect(readFileSync(f, "utf8")).not.toContain("memcontext");
  });
});

describe("yaml edge cases", () => {
  it("handles an empty inline map and never touches a same-named child of another map", () => {
    const f = join(home, "c.yaml");
    writeFileSync(f, `extensions: {}\nother:\n  memcontext:\n    keep: true\n`);
    expect(ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  enabled: true")).toBe(true);
    expect(readFileSync(f, "utf8").startsWith("extensions:\n  memcontext:\n    enabled: true\n")).toBe(true);
    expect(removeYamlChild(f, "extensions", "memcontext")).toBe(true);
    const after = readFileSync(f, "utf8");
    expect(after).toContain("other:\n  memcontext:\n    keep: true");
    expect(after).not.toMatch(/^extensions:/m);
    writeFileSync(f, `extensions:\n  memcontext:\n    uri: https://mcp.memcontext.in/mcp\n\n  developer:\n    enabled: true\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(true);
    expect(readFileSync(f, "utf8")).toContain("extensions:\n\n  developer:");
    writeFileSync(f, `extensions:\n  memcontext:\n    uri: https://someone-else/mcp\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    // Four-space files keep their indentation, and siblings are never nested under or removed with ours.
    writeFileSync(f, `extensions:\n    developer:\n        enabled: true\n`);
    ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  uri: https://mcp.memcontext.in/mcp");
    expect(readFileSync(f, "utf8")).toBe(`extensions:\n    memcontext:\n        uri: https://mcp.memcontext.in/mcp\n    developer:\n        enabled: true\n`);
    removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp");
    expect(readFileSync(f, "utf8")).toBe(`extensions:\n    developer:\n        enabled: true\n`);
    // A column-0 comment between entries stays inside the block.
    writeFileSync(f, `extensions:\n    memcontext:\n        uri: https://mcp.memcontext.in/mcp\n# my note\n    developer:\n        enabled: true\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(true);
    expect(readFileSync(f, "utf8")).toBe(`extensions:\n# my note\n    developer:\n        enabled: true\n`);
    // A column-0 comment inside our node never strands its remaining lines.
    writeFileSync(f, `extensions:\n  developer:\n    enabled: true\n  memcontext:\n    uri: https://mcp.memcontext.in/mcp\n# note\n    timeout: 300\n  other:\n    a: 1\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(true);
    expect(readFileSync(f, "utf8")).toBe(`extensions:\n  developer:\n    enabled: true\n  other:\n    a: 1\n`);
    // A quoted top-level key is the same key (never append a duplicate).
    writeFileSync(f, `"extensions":\n  developer:\n    enabled: true\n`);
    ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  uri: https://mcp.memcontext.in/mcp");
    expect(readFileSync(f, "utf8").match(/extensions/g)).toHaveLength(1);
    // "extensions :" (space before the colon) is the same key.
    writeFileSync(f, `extensions :\n  developer:\n    enabled: true\n`);
    ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  uri: https://mcp.memcontext.in/mcp");
    expect(readFileSync(f, "utf8").match(/extensions/g)).toHaveLength(1);
    // A UTF-8 BOM is kept and does not hide the key.
    writeFileSync(f, `\uFEFFextensions:\n  developer:\n    enabled: true\n`);
    ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  uri: https://mcp.memcontext.in/mcp");
    const withBom = readFileSync(f, "utf8");
    expect(withBom.startsWith("\uFEFFextensions:\n")).toBe(true);
    expect(withBom.match(/extensions/g)).toHaveLength(1);
    // A user node that only mentions our URL in a comment is never removed.
    writeFileSync(f, `extensions:\n  memcontext:\n    uri: https://my-own-server/mcp # was https://mcp.memcontext.in/mcp\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    // A quoted existing child key is recognised (no duplicate), and a URL inside a nested block never proves ownership.
    writeFileSync(f, `extensions:\n  "memcontext":\n    uri: https://mine/mcp\n`);
    expect(ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  uri: https://mcp.memcontext.in/mcp")).toBe(false);
    writeFileSync(f, `extensions:\n  memcontext:\n    uri: https://mine/mcp\n    notes: |\n      uri: https://mcp.memcontext.in/mcp\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    // Layouts the line editor can't handle safely are refused, not corrupted.
    for (const layout of [`{}\n`, `  extensions:\n    a: 1\n`, `extensions:\n  a: 1\n...\n`, `---\nextensions:\n  a: 1\n`]) {
      writeFileSync(f, layout);
      expect(() => ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  x: 1")).toThrow(/unsupported YAML layout/);
      expect(readFileSync(f, "utf8")).toBe(layout);
    }
    // An anchor used elsewhere keeps the node (removing it would break the config).
    writeFileSync(f, `extensions:\n  memcontext: &mc\n    uri: https://mcp.memcontext.in/mcp\n  copy: *mc\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    writeFileSync(f, `extensions:\n  memcontext: &shared_server-\n    uri: https://mcp.memcontext.in/mcp\n  copy: *shared_server-\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    writeFileSync(f, `extensions:\n  memcontext: &header_name\n    uri: https://mcp.memcontext.in/mcp\nheaders:\n  *header_name: x\n`);
    expect(removeYamlChild(f, "extensions", "memcontext", "https://mcp.memcontext.in/mcp")).toBe(false);
    writeFileSync(f, `extensions: [a, b]\n`);
    expect(() => ensureYamlChild(f, "extensions", "memcontext", "memcontext:\n  x: 1")).toThrow(/inline/);
  });
});

describe("args", () => {
  it("parses flags", () => {
    expect(parseArgs(["install", "--only", "claude,cursor", "--dry-run", "--source=github"])).toMatchObject({ _: ["install"], only: "claude,cursor", dryRun: true, source: "github" });
  });
});

describe("targets", () => {
  it("every target has a unique id and aliases resolve", () => {
    const ids = TARGETS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(findTarget("claude")?.id).toBe("claude-code");
    expect(findTarget("agy")?.id).toBe("antigravity");
    expect(findTarget("nope")).toBeUndefined();
  });

  it("installs file-based targets into a fake home and uninstalls cleanly", async () => {
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ plugins: ["zenox@latest"], mcp: {} }));
    for (const id of ["opencode", "zed", "warp", "cline", "windsurf", "goose", "kiro", "cursor"]) {
      const t = findTarget(id);
      if (!t) throw new Error(id);
      await t.install(ctx);
    }
    expect(readJsonc(join(home, ".config", "opencode", "opencode.json")).plugins).toEqual(["zenox@latest", "opencode-memcontext@latest"]);
    expect(readJsonc(join(home, ".config", "zed", "settings.json")).context_servers).toEqual({ memcontext: { url: "https://mcp.memcontext.in/mcp" } });
    expect(readJsonc(join(home, ".warp", ".mcp.json")).mcpServers).toBeTruthy();
    expect(readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8")).toContain("type: streamable_http");
    expect(existsSync(join(home, ".cursor", "plugins", "local", "memcontext", ".cursor-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(home, ".cursor", "plugins", "local", "memcontext", "dist", "hook.cjs"))).toBe(true);
    for (const id of ["opencode", "zed", "goose", "cursor"]) await findTarget(id)?.uninstall(ctx);
    expect(readJsonc(join(home, ".config", "opencode", "opencode.json")).plugins).toEqual(["zenox@latest"]);
    expect(readJsonc(join(home, ".config", "zed", "settings.json")).context_servers).toEqual({});
    expect(readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8")).not.toContain("memcontext");
    expect(existsSync(join(home, ".cursor", "plugins", "local", "memcontext"))).toBe(false);
  });

  it("merges Codex user hooks idempotently and keeps the user's own hooks", () => {
    const f = join(home, "hooks.json");
    writeFileSync(f, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
    writeClaudeStyleHooks(f, "/x/.memcontext/bin/hook.cjs", "codex", [["SessionStart", "session-start", 15], ["Stop", "stop", 30, true]]);
    writeClaudeStyleHooks(f, "/x/.memcontext/bin/hook.cjs", "codex", [["SessionStart", "session-start", 15], ["Stop", "stop", 30, true]]);
    const data = readJsonc(f) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; async?: boolean }> }>> };
    expect(data.hooks.SessionStart).toHaveLength(1);
    expect(data.hooks.Stop).toHaveLength(2);
    expect(data.hooks.Stop?.[1]?.hooks[0]).toMatchObject({ command: 'node "/x/.memcontext/bin/hook.cjs" codex stop', async: true });
    removeClaudeStyleHooks(f);
    expect((readJsonc(f) as { hooks: Record<string, unknown[]> }).hooks).toEqual({ Stop: [{ hooks: [{ type: "command", command: "say done" }] }] });
  });

  it("never replaces or removes a user's own memcontext MCP entry or folder", async () => {
    const f = join(home, ".warp", ".mcp.json");
    mkdirSync(join(home, ".warp"), { recursive: true });
    writeFileSync(f, JSON.stringify({ mcpServers: { memcontext: { url: "https://mcp.memcontext.in/mcp", headers: { "MEMCONTEXT-API-KEY": "mc_x" } } } }));
    const res = await findTarget("warp")?.install(ctx);
    expect(res?.notes?.[0]).toContain("Kept your existing");
    await findTarget("warp")?.uninstall(ctx);
    expect(readJsonc(f).mcpServers).toEqual({ memcontext: { url: "https://mcp.memcontext.in/mcp", headers: { "MEMCONTEXT-API-KEY": "mc_x" } } });
    mkdirSync(join(home, ".cursor", "plugins", "local", "memcontext"), { recursive: true });
    await expect(findTarget("cursor")?.install(ctx)).rejects.toThrow(/not installed by memcontext-plugin/);
  });

  it.skipIf(process.platform === "win32")("re-install runs `plugin update` when the app says it is already installed", async () => {
    const bin = mkdtempSync(join(tmpdir(), "mc-bin-"));
    const log = join(bin, "calls.log");
    // Fake `claude`: marketplace already added, plugin already installed.
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in\n  *"marketplace add"*) echo "Marketplace already exists"; exit 1;;\n  *"plugin install"*) echo "Plugin already installed"; exit 1;;\nesac\nexit 0\n`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      await findTarget("claude-code")?.install(ctx);
    } finally {
      process.env.PATH = prevPath;
    }
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toEqual([
      `plugin marketplace add ${root}`,
      "plugin marketplace update memcontext",
      "plugin install memcontext@memcontext --scope user",
      "plugin update memcontext@memcontext",
    ]);
  });

  it("dry run never touches the filesystem", async () => {
    const res = await findTarget("zed")?.install({ ...ctx, dryRun: true });
    expect(res?.steps[0]).toContain("context_servers.memcontext");
    expect(existsSync(join(home, ".config", "zed"))).toBe(false);
  });
});
