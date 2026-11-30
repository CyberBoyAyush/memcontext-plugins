import { randomBytes } from "node:crypto";
import { MemoryRuntime, mcpUrl, withTimeout, type TranscriptMessage } from "@memcontext/plugin-core";
import { detectClient, hasMemcontextServer, MCP_NAME, parseOptions, skillsDir, transcriptFromV1 } from "./shared.js";
import type { V1Hooks, V1Input, V1MessageWithParts } from "./types.js";

/**
 * OpenCode V1 and Kilo Code plugin (https://opencode.ai/v1/docs/plugins.md, https://kilo.ai/docs/automate/extending/plugins).
 * - config: add the remote MCP server and the bundled skills folder
 * - chat.message: add prompt-time recall as a synthetic part of the user message (hidden in the UI, cache-friendly)
 * - experimental.chat.system.transform: add the session block (stable per session)
 * - experimental.session.compacting: memory for the summary + final capture
 * - event: session.idle -> capture, session.compacted -> handoff, session.deleted -> finalize
 */
export async function serverV1(input: V1Input, rawOptions?: Record<string, unknown>): Promise<V1Hooks> {
  const options = parseOptions(rawOptions);
  const rt = new MemoryRuntime({
    client: options.client ?? detectClient(),
    cwd: input.worktree || input.directory,
    project: options.project,
    settings: options.settings,
    storeAs: "opencode",
  });

  const fetchMessages = async (id: string): Promise<V1MessageWithParts[]> => {
    const res = await input.client.session.messages({ path: { id } });
    if (Array.isArray(res)) return res;
    return res?.data ?? [];
  };
  const load = async (id: string): Promise<TranscriptMessage[]> => transcriptFromV1(await fetchMessages(id));

  return {
    config: async (config) => {
      if (options.mcp) {
        config.mcp ??= {};
        if (!hasMemcontextServer(Object.entries(config.mcp))) config.mcp[MCP_NAME] = { type: "remote", url: mcpUrl(), enabled: true };
      }
      const dir = options.skills ? skillsDir() : undefined;
      if (dir) {
        config.skills ??= {};
        config.skills.paths ??= [];
        if (!config.skills.paths.includes(dir)) config.skills.paths.push(dir);
      }
    },

    "chat.message": async (hookInput, output) => {
      try {
        const id = hookInput.sessionID;
        const prompt = output.parts
          .filter((p) => p.type === "text" && !p.synthetic && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        // Warm the session block so the system transform below finds it ready.
        const [, recall] = await Promise.all([withTimeout(rt.sessionStart(id), 8000, ""), rt.recall(id, prompt)]);
        if (!recall || !rt.activeFor(id)) return;
        output.parts.push({
          id: `prt_memcontext_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`,
          sessionID: id,
          messageID: output.message.id,
          type: "text",
          text: recall,
          synthetic: true,
        });
      } catch {
        // Fail open.
      }
    },

    "experimental.chat.system.transform": async (hookInput, output) => {
      if (!hookInput.sessionID) return;
      const start = await withTimeout(rt.sessionStart(hookInput.sessionID), 8000, "");
      if (start && rt.activeFor(hookInput.sessionID)) output.system.push(start);
    },

    "experimental.session.compacting": async (hookInput, output) => {
      const id = hookInput.sessionID;
      const [extra] = await Promise.all([
        rt.compactionContext(id),
        withTimeout(
          load(id).then((messages) => rt.capture(id, messages, true)),
          5000,
          undefined,
        ),
      ]);
      // Recheck right before injecting: the account may have changed while both operations ran.
      if (extra && rt.activeFor(id)) output.context.push(extra);
    },

    event: async ({ event }) => {
      try {
        const props = event.properties ?? {};
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : undefined;
        const info = props.info;
        const deletedID = info && typeof info === "object" && "id" in info && typeof info.id === "string" ? info.id : undefined;
        if (event.type === "session.idle" && sessionID) {
          const id = sessionID;
          rt.scheduleCapture(id, () => load(id), options.captureDelayMs);
        } else if (event.type === "session.compacted" && sessionID) {
          const id = sessionID;
          const messages = await withTimeout(fetchMessages(id), 5000, []);
          const summary = [...messages].reverse().find((m) => m.info.role === "assistant" && m.info.summary === true);
          const text = summary?.parts
            .filter((p) => p.type === "text" && typeof p.text === "string")
            .map((p) => p.text)
            .join("\n");
          await rt.compacted(id, text);
        } else if (event.type === "session.deleted" && deletedID) {
          await rt.end(deletedID);
        }
      } catch {
        // Fail open.
      }
    },

    dispose: async () => {
      await rt.endAll(2500);
      rt.dispose();
    },
  };
}
