import { loadCredentials, MemContextClient, MemoryRuntime } from "@memcontext/plugin-core";
import { registerCli } from "./cli.js";
import { memContextConfigSchema, parseConfig, PLUGIN_ID, PLUGIN_NAME, resolveProject } from "./config.js";
import { isPrivateSession, registerCommands, registerTools, type Surface } from "./tools.js";
import { readCompactionSummary, transcriptFromOpenClaw } from "./transcript.js";
import type { AgentContext, OpenClawPluginApi } from "./types.js";


// The per-conversation id (changes on reset) — not the long-lived sessionKey, so owner claims and
// opt-out markers never lock a whole chat channel.
const sessionKey = (ctx: { sessionKey?: string; sessionId?: string }) => ctx.sessionId || ctx.sessionKey || "default";



/**
 * Native OpenClaw plugin (https://docs.openclaw.ai/plugins/hooks/reference.md):
 * - before_prompt_build -> prependContext: session block on the first turn + prompt recall every turn
 * - agent_end -> ingest the session transcript
 * - before_compaction / before_reset / session_end -> final ingest; after_compaction -> handoff from the summary
 * - tools memcontext_search / memcontext_store, /remember, /recall, `openclaw memcontext …`
 */
const plugin = {
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  description: "Hosted long-term memory for OpenClaw, shared with every AI app through MemContext",
  kind: "memory",
  configSchema: memContextConfigSchema,
  register(api: OpenClawPluginApi) {
    const config = parseConfig(api.pluginConfig);
    const debug = (message: string) => {
      if (config.debug) (api.logger.debug ?? api.logger.info)(message);
    };
    const client = new MemContextClient({ client: "openclaw", apiKey: config.apiKey, apiUrl: config.apiUrl, timeoutMs: config.requestTimeoutMs });
    let workspaceDir: string | undefined;
    const runtimes = new Map<string, MemoryRuntime>();

    // One runtime per workspace directory: settings (opt-outs) come from that workspace, never from another dir with the same project name.
    const runtimeFor = (dir: string | undefined) => {
      if (dir) workspaceDir = dir;
      const project = resolveProject(config, workspaceDir) ?? "";
      const key = workspaceDir ?? `project:${project}`;
      let rt = runtimes.get(key);
      if (!rt) {
        rt = new MemoryRuntime({
          client: "openclaw",
          cwd: workspaceDir,
          project: project || undefined,
          api: client,
          settings: { recallOnPrompt: config.autoRecall, injectOnStart: config.autoRecall, capture: config.autoCapture },
          guideSuffix: "- In OpenClaw the tools are memcontext_store (save_memory) and memcontext_search (search_memory).",
          log: debug,
        });
        runtimes.set(key, rt);
      }
      return rt;
    };
    const surface: Surface = { api: client, config, project: () => resolveProject(config, workspaceDir) };

    if (!config.apiKey && !process.env.MEMCONTEXT_API_KEY && !loadCredentials()) {
      api.logger.info("[memcontext] not connected - run `openclaw memcontext setup` or `npx memcontext-plugin login`");
    }

    registerTools(api, surface);
    registerCommands(api, surface);
    registerCli(api, surface);

    // Sessions whose every turn so far came from the owner. A turn without that proof makes the whole
    // session ineligible for good; events that carry no sender facts (compaction, reset) only act on these.
    const authorized = new Set<string>();
    const admitTurn = (ctx: AgentContext): boolean => {
      const id = sessionKey(ctx);
      if (isPrivateSession(ctx, config.allowSharedChats)) {
        authorized.add(id);
        return true;
      }
      authorized.delete(id);
      runtimeFor(ctx.workspaceDir).deny(id);
      return false;
    };
    const wasAuthorized = (ctx: AgentContext) => authorized.has(sessionKey(ctx)) && isPrivateSession({ sessionKey: ctx.sessionKey }, config.allowSharedChats);

    api.on("before_prompt_build", async (event, ctx: AgentContext) => {
      if (ctx.trigger && ctx.trigger !== "user") return undefined;
      if (!admitTurn(ctx)) return undefined;
      const rt = runtimeFor(ctx.workspaceDir);
      const id = sessionKey(ctx);
      const prompt = typeof event.currentUserMessage === "string" ? event.currentUserMessage : event.prompt;
      const [start, recall] = await Promise.all([rt.sessionStartOnce(id), rt.recall(id, prompt)]);
      const context = rt.deliver(id, start, recall); // ownership rechecked after both requests
      return context ? { prependContext: context } : undefined;
    });

    api.on("agent_end", async (event, ctx) => {
      // Same rule as the prompt hook: only user runs count (a webhook/cron run must never deny the session).
      if (ctx.trigger && ctx.trigger !== "user") return;
      if (!admitTurn(ctx)) return;
      await runtimeFor(ctx.workspaceDir).capture(sessionKey(ctx), transcriptFromOpenClaw(event.messages), false);
    });

    api.on("before_compaction", async (event, ctx) => {
      if (!config.flushOnCompaction || !event.messages?.length || !wasAuthorized(ctx)) return;
      await runtimeFor(ctx.workspaceDir).capture(sessionKey(ctx), transcriptFromOpenClaw(event.messages), true);
    });

    api.on("after_compaction", async (event, ctx) => {
      if (!wasAuthorized(ctx)) return;
      const rt = runtimeFor(ctx.workspaceDir);
      await rt.compacted(sessionKey(ctx), config.flushOnCompaction ? readCompactionSummary(event.sessionFile) : undefined);
    });

    api.on("before_reset", async (event, ctx) => {
      const rt = runtimeFor(ctx.workspaceDir);
      const id = sessionKey(ctx);
      if (config.flushOnReset && wasAuthorized(ctx)) await rt.end(id, event.messages?.length ? transcriptFromOpenClaw(event.messages) : undefined);
      else rt.forget(id);
      authorized.delete(id);
    });

    api.on("session_end", async (_event, ctx) => {
      for (const rt of runtimes.values()) await rt.end(sessionKey(ctx));
    });

    api.on("gateway_stop", async () => {
      await Promise.all([...runtimes.values()].map((rt) => rt.endAll(1500)));
      for (const rt of runtimes.values()) rt.dispose();
    });
  },
};

export default plugin;
