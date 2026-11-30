import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { mcpUrl, MemoryRuntime, messagesFromRecords, type TranscriptMessage } from "@memcontext/plugin-core";
import type { PluginAPI, PluginThread, ThreadMessage } from "./amp-types.js";

// The plugin `description` export is appended by build.mjs as a static literal, which Amp reads without running the file.

/** Skill files keyed by skill name then relative path; inlined by build.mjs. */
type SkillFiles = Record<string, Record<string, string>>;
declare const __MEMCONTEXT_SKILLS__: SkillFiles | undefined;

function readSkillsFromDisk(): SkillFiles {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills");
  const out: SkillFiles = {};
  if (!existsSync(dir)) return out;
  const walk = (base: string, d: string, files: Record<string, string>) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(base, full, files);
      else files[relative(base, full)] = readFileSync(full, "utf8");
    }
  };
  for (const name of readdirSync(dir)) {
    const files: Record<string, string> = {};
    walk(join(dir, name), join(dir, name), files);
    if (files["SKILL.md"]) out[name] = files;
  }
  return out;
}

const bundledSkills = (): SkillFiles => (typeof __MEMCONTEXT_SKILLS__ !== "undefined" ? __MEMCONTEXT_SKILLS__ : readSkillsFromDisk());

/** Single-file plugins may only register skills from their cache directory, so write them there first. */
async function registerSkills(amp: PluginAPI): Promise<void> {
  const cacheDirectory = amp.system?.cacheDirectory;
  if (!cacheDirectory || typeof amp.registerSkill !== "function") return;
  const root = join(cacheDirectory, "skills");
  for (const [name, files] of Object.entries(bundledSkills())) {
    try {
      const dir = join(root, name);
      for (const [rel, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, rel)), { recursive: true });
        await writeFile(join(dir, rel), content);
      }
      // The core skill brings the MCP server; a configured `amp.mcpServers.memcontext` takes precedence.
      if (name === "memcontext") await writeFile(join(dir, "mcp.json"), `${JSON.stringify({ memcontext: { url: mcpUrl() } }, null, 2)}\n`);
      await amp.registerSkill({ path: dir });
    } catch (error) {
      amp.logger.log(`[memcontext] skill ${name} not registered: ${(error as Error).message}`);
    }
  }
}

const PAGE = 20;

/** Full thread transcript (pre-compaction too), oldest first. */
async function readThread(thread: PluginThread): Promise<ThreadMessage[] | null> {
  if (typeof thread.messages !== "function") return null;
  const all: ThreadMessage[] = [];
  for (let page = 0; page < 250; page++) {
    const batch = await thread.messages({ full: true, from: "start", offset: page * PAGE, limit: PAGE });
    all.push(...batch);
    if (batch.length < PAGE) break;
  }
  return all;
}

const toTranscript = (messages: readonly ThreadMessage[]): TranscriptMessage[] => messagesFromRecords(messages);

/**
 * Amp plugin (https://ampcode.com/docs/customize/plugins):
 * - agent.start -> { message }: hidden context appended to the user message (session block first, then recall)
 * - agent.end -> ingest the thread transcript in the background
 * - registerSkill: bundled MemContext skills (the core one also declares the MCP server)
 */
export default async function memcontext(amp: PluginAPI): Promise<void> {
  const root = amp.system?.workspaceRoot;
  const toPath = amp.helpers?.filePathFromURI;
  const cwd = root && toPath ? toPath(root) : root?.replace(/^file:\/\//, "") || process.cwd();
  const rt = new MemoryRuntime({
    client: "amp",
    cwd,
    startTimeoutMs: 6000,
    guideSuffix: "- The MemContext tools come from the memcontext MCP server (also bundled by the `memcontext` skill; load it if the tools are not listed).",
    log: (m) => amp.logger.log(m),
  });
  // agent.end only carries the current turn; keep turns per thread when the thread API is unavailable.
  const turns = new Map<string, Map<string, ThreadMessage>>();
  const pending = new Set<Promise<void>>();

  await registerSkills(amp);

  amp.on("agent.start", async (event) => {
    try {
      const id = event.thread.id;
      const [start, recall] = await Promise.all([rt.sessionStartOnce(id), rt.recall(id, event.message)]);
      const content = rt.deliver(id, start, recall); // ownership rechecked after both requests
      return content ? { message: { content, display: false } } : {};
    } catch {
      return {};
    }
  });

  amp.on("agent.end", (event, ctx) => {
    const id = event.thread.id;
    let log = turns.get(id);
    if (!log) turns.set(id, (log = new Map()));
    for (const m of event.messages) log.set(String(m.id), m);
    const fallback = [...log.values()];
    const job = readThread(ctx.thread)
      .catch(() => null)
      // Only the full thread can prove a fresh start; the turn-only fallback never verifies a new session.
      .then((full) => {
        if (!(full && full.length)) return rt.capture(id, toTranscript(fallback), false, true);
        const transcript = toTranscript(full);
        rt.remember(id, transcript); // newest full snapshot is the final's source even if uploads are queued
        return rt.capture(id, transcript, false);
      })
      .finally(() => pending.delete(job));
    pending.add(job);
  });

  amp.onDispose?.(async () => {
    // Let in-flight thread reads reach the runtime before the final upload.
    await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 1500))]);
    await rt.endAll(2500);
    rt.dispose();
  });
}
