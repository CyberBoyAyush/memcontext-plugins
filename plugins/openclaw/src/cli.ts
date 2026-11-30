import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { getAuthHeader, loginWithBrowser } from "@memcontext/plugin-core";
import { PLUGIN_ID } from "./config.js";
import { formatHits, searchWithFallback, type Surface } from "./tools.js";
import type { CommandLike, OpenClawPluginApi } from "./types.js";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function isCommandLike(value: unknown): value is CommandLike {
  return isRecord(value) && typeof value.command === "function" && typeof value.description === "function" && typeof value.action === "function";
}

const configPath = () => path.join(process.env.OPENCLAW_HOME || path.join(os.homedir(), ".openclaw"), "openclaw.json");

function readConfig(): Json {
  const file = configPath();
  if (!fs.existsSync(file)) return {};
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

function writeConfig(config: Json): void {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Atomic replace so a crash never leaves a half-written gateway config.
  const tmp = `${file}.memcontext-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    }),
  );
}

/** Enable the plugin entry and take the memory slot; optionally store an explicit API key. */
export function applySetup(config: Json, apiKey?: string, clearKey = false): Json {
  const plugins = isRecord(config.plugins) ? config.plugins : {};
  const entries = isRecord(plugins.entries) ? plugins.entries : {};
  const slots = isRecord(plugins.slots) ? plugins.slots : {};
  const existing = isRecord(entries[PLUGIN_ID]) ? (entries[PLUGIN_ID] as Json) : {};
  const existingConfig = isRecord(existing.config) ? existing.config : {};
  const hooks = isRecord(existing.hooks) ? existing.hooks : {};
  entries[PLUGIN_ID] = {
    ...existing,
    enabled: true,
    // agent_end / before_prompt_build need conversation access for non-bundled plugins.
    hooks: { ...hooks, allowConversationAccess: true },
    // Switching to browser sign-in removes a stored key (it would otherwise keep winning).
    config: Object.fromEntries(Object.entries({ ...existingConfig, ...(apiKey ? { apiKey } : {}) }).filter(([k]) => !(clearKey && k === "apiKey"))),
  };
  slots.memory = PLUGIN_ID;
  return { ...config, plugins: { ...plugins, entries, slots } };
}

export function registerCli(api: OpenClawPluginApi, s: Surface): void {
  api.registerCli(
    ({ program }) => {
      if (!isCommandLike(program)) return;
      const root = program.command("memcontext").description("MemContext memory plugin commands");

      root
        .command("setup")
        .description("Connect MemContext (browser sign-in or API key) and make it the memory plugin")
        .action(async () => {
          let config: Json;
          try {
            config = readConfig();
          } catch (error) {
            console.log(`Refusing to edit an invalid OpenClaw config: ${(error as Error).message}`);
            return;
          }
          const mode = (await ask("Sign in with your browser (recommended) or paste an API key? [B/k]: ")).toLowerCase();
          let apiKey: string | undefined;
          if (mode === "k" || mode === "key") {
            apiKey = await ask("MemContext API key (mc_...), or ${ENV_VAR}: ");
            if (!apiKey) {
              console.log("No API key provided. Setup cancelled.");
              return;
            }
          } else {
            try {
              await loginWithBrowser({ onUrl: (url) => console.log(`Opening ${url}`) });
              console.log("Signed in. Credentials saved to ~/.memcontext/credentials.json (shared with every MemContext plugin).");
            } catch (error) {
              console.log(`Sign-in failed: ${(error as Error).message}`);
              return;
            }
          }
          // Re-read after the browser round trip so edits made meanwhile are not overwritten.
          try {
            config = readConfig();
          } catch (error) {
            console.log(`Refusing to edit an invalid OpenClaw config: ${(error as Error).message}`);
            return;
          }
          writeConfig(applySetup(config, apiKey, !apiKey));
          if (!apiKey) {
            const override = ["MEMCONTEXT_OPENCLAW_API_KEY", "MEMCONTEXT_API_KEY"].find((k) => process.env[k]?.trim());
            if (override) console.log(`Warning: ${override} is set in the environment and takes precedence, so the browser sign-in is not active until you unset it.`);
          }
          console.log(`Saved ${configPath()} (owner-only permissions). Restart OpenClaw to apply: openclaw gateway restart`);
        });

      root
        .command("status")
        .description("Show MemContext connection status")
        .action(async () => {
          const auth = s.config.apiKey ? "plugin config apiKey" : (await getAuthHeader({ refresh: false }))?.source;
          console.log(auth ? `Connected via ${auth}. Project: ${s.project() ?? "(none)"}` : "Not connected. Run: openclaw memcontext setup");
        });

      root
        .command("search")
        .description("Search MemContext memories")
        .action(async (...args: unknown[]) => {
          const query = (typeof args[0] === "string" && args[0]) || (await ask("Search query: "));
          if (!query) return;
          try {
            const outcome = await searchWithFallback(s, query, 5);
            console.log(outcome.memories.length ? formatHits(outcome.memories) : "No memories found.");
          } catch (error) {
            console.log(`Search failed: ${(error as Error).message}`);
          }
        });
    },
    { commands: ["memcontext"] },
  );
}
