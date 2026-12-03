import { claimOwner, NotAuthenticatedError, type ContextMemory, type MemContextClient } from "@memcontext/plugin-core";
import type { MemContextPluginConfig, MemoryCategory } from "./config.js";
import { containsSensitiveContent, formatRelativeDate, inferCategory } from "./memory-utils.js";
import type { AgentContext, OpenClawPluginApi, ToolContext, ToolDefinition, ToolResult } from "./types.js";

export interface Surface {
  api: MemContextClient;
  config: MemContextPluginConfig;
  project: () => string | undefined;
}

type SearchHit = ContextMemory & { createdAt?: string };

const CATEGORIES: MemoryCategory[] = ["preference", "fact", "decision", "context"];
/** Owner, or an authorized local surface with no chat sender. */
const ownerCommand = (ctx: { senderIsOwner?: boolean; isAuthorizedSender?: boolean; senderId?: string }, allowShared: boolean) =>
  allowShared || ctx.senderIsOwner === true || (ctx.isAuthorizedSender === true && !ctx.senderId);
const OWNER_ONLY = "MemContext commands are available to the agent owner only.";
export const NOT_CONNECTED = "MemContext is not connected. Run `openclaw memcontext setup` (or `npx memcontext-plugin login`).";

const errorText = (error: unknown) => (error instanceof NotAuthenticatedError ? NOT_CONNECTED : error instanceof Error ? error.message : String(error));

/** Project-scoped search that falls back to all memories when the project has none. */
export async function searchWithFallback(
  s: Surface,
  query: string,
  limit: number,
  project = s.project(),
  expectAccount?: string | null,
): Promise<{ memories: SearchHit[]; scope: "project" | "global" | "project_fallback" }> {
  if (!project) return { memories: (await s.api.search({ query, limit, expectAccount })).memories, scope: "global" };
  const scoped = (await s.api.search({ query, limit, project, expectAccount })).memories;
  if (scoped.length) return { memories: scoped, scope: "project" };
  return { memories: (await s.api.search({ query, limit, expectAccount })).memories, scope: "project_fallback" };
}

export function formatHits(memories: SearchHit[]): string {
  return memories
    .map((m, i) => {
      const meta = [m.category ?? "context", m.project, typeof m.relevance === "number" ? `${Math.round(m.relevance * 100)}%` : "", formatRelativeDate(m.createdAt)].filter(Boolean).join(" | ");
      return `${i + 1}. ${m.content} [${meta}]`;
    })
    .join("\n");
}

/**
 * Personal memory only in the operator's own conversations.
 * - A host-minted memory audience decides when present: "owner-private" yes, "conversation" (groups,
 *   other senders) no. A host that says the sender is not the owner also means no.
 * - Without one (this plugin registers no native memory provider), the session key decides: group, room,
 *   channel, thread and per-peer DM sessions carry other people; the main session is the operator's
 *   (senders OpenClaw lets into it were approved by the operator — use dmScope per-peer to isolate them).
 * `allowSharedChats` opts in everywhere.
 */
export const isPrivateSession = (ctx: AgentContext | ToolContext | undefined, allowShared: boolean): boolean => {
  if (allowShared) return true;
  if (ctx?.memoryAudience) return ctx.memoryAudience.kind === "owner-private";
  if (ctx?.senderIsOwner === false || ("requester" in (ctx ?? {}) && (ctx as AgentContext).requester?.senderIsOwner === false)) return false;
  return !/:(group|channel|room|dm|direct|peer|thread|topic|guild)(:|$)/i.test(ctx?.sessionKey ?? "");
};

const text = (value: string, details: unknown = {}): ToolResult => ({ content: [{ type: "text", text: value }], details });

export function registerTools(api: OpenClawPluginApi, s: Surface): void {
  // Tools exist only in the operator's own conversations, and act only as that conversation's MemContext
  // owner (pinned per request): after an account switch they refuse instead of using the new account.
  const gate =
    <P>(build: (pin: () => string | null | Error) => ToolDefinition<P>) =>
    (ctx: ToolContext) => {
      if (!isPrivateSession(ctx, s.config.allowSharedChats)) return null;
      const id = ctx.sessionId || ctx.sessionKey;
      return build(() => {
        const current = s.api.fingerprint();
        // The owner is claimed by the prompt hook at the conversation's first turn; without one, refuse.
        const owner = id ? claimOwner("openclaw", id, null) : null;
        if (!owner) return new Error(current ? "this conversation has no confirmed MemContext owner yet" : NOT_CONNECTED);
        if (owner !== current) return new Error("this conversation belongs to a different MemContext account than the one signed in now");
        return owner;
      });
    };
  api.registerTool<{ query: string; limit?: number; project?: string }>(
    gate((pin) => ({
      name: "memcontext_search",
      label: "MemContext Search",
      description: "Search long-term MemContext memories for relevant prior facts, preferences and decisions.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What memory to search for" },
          limit: { type: "number", description: "Maximum number of results (default: 5)" },
          project: { type: "string", description: "Optional MemContext project scope override" },
        },
        required: ["query"],
      },
      async execute(_id, params) {
        try {
          const account = pin();
          if (account instanceof Error) return text(`MemContext search refused: ${account.message}.`, { error: account.message });
          const outcome = await searchWithFallback(s, params.query, params.limit ?? s.config.maxRecallResults, params.project?.trim() || s.project(), account);
          // Switched accounts while the request was in flight: drop the results.
          if (s.api.fingerprint() !== account) return text("MemContext search refused: the signed-in account changed.", { error: "account changed" });
          if (!outcome.memories.length) return text("No relevant memories found.", { count: 0, scope: outcome.scope });
          return text(formatHits(outcome.memories), { count: outcome.memories.length, memories: outcome.memories, scope: outcome.scope });
        } catch (error) {
          return text(`MemContext search failed: ${errorText(error)}`, { error: errorText(error) });
        }
      },
    })),
    { name: "memcontext_search" },
  );

  api.registerTool<{ content: string; category?: MemoryCategory; project?: string; userRequested?: boolean }>(
    gate((pin) => ({
      name: "memcontext_store",
      label: "MemContext Store",
      description:
        "Store a durable fact, preference, decision, or context item in MemContext (one atomic fact per call). Saves you decide on yourself are kept only if they are durable knowledge (otherwise 'skipped': do not retry); set userRequested when the user explicitly asked you to remember it.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "What should be remembered" },
          category: { type: "string", enum: CATEGORIES },
          project: { type: "string", description: "Optional MemContext project scope override" },
          userRequested: { type: "boolean", description: "true only when the user explicitly asked to remember this" },
        },
        required: ["content"],
      },
      async execute(_id, params) {
        if (containsSensitiveContent(params.content)) {
          return text("Refusing to store content that appears to contain secrets or credentials.", { blocked: true });
        }
        try {
          const category = params.category && CATEGORIES.includes(params.category) ? params.category : inferCategory(params.content);
          const account = pin();
          if (account instanceof Error) return text(`MemContext store refused: ${account.message}.`, { error: account.message });
          const result = await s.api.save({ content: params.content, category, project: params.project?.trim() || s.project(), agent: params.userRequested !== true, expectAccount: account });
          if (result.status === "skipped") return text(result.message ?? "Not saved.", result);
          return text(`Saved memory (${result.status ?? "saved"}): ${params.content}`, result);
        } catch (error) {
          return text(`MemContext store failed: ${errorText(error)}`, { error: errorText(error) });
        }
      },
    })),
    { name: "memcontext_store" },
  );
}

export function registerCommands(api: OpenClawPluginApi, s: Surface): void {
  api.registerCommand({
    name: "remember",
    description: "Save something durable to MemContext",
    acceptsArgs: true,
    requireAuth: true,
    handler: async (ctx) => {
      if (!ownerCommand(ctx, s.config.allowSharedChats)) return { text: OWNER_ONLY };
      const content = ctx.args?.trim();
      if (!content) return { text: "Usage: /remember <text to remember>" };
      if (containsSensitiveContent(content)) return { text: "Refusing to store content that appears to contain secrets or credentials." };
      try {
        const result = await s.api.save({ content, category: inferCategory(content), project: s.project() });
        return { text: `Remembered (${result.status ?? "saved"}): ${content}` };
      } catch (error) {
        return { text: `Failed to save memory: ${errorText(error)}` };
      }
    },
  });

  api.registerCommand({
    name: "recall",
    description: "Search MemContext memories",
    acceptsArgs: true,
    requireAuth: true,
    handler: async (ctx) => {
      if (!ownerCommand(ctx, s.config.allowSharedChats)) return { text: OWNER_ONLY };
      const query = ctx.args?.trim();
      if (!query) return { text: "Usage: /recall <query>" };
      try {
        const outcome = await searchWithFallback(s, query, s.config.maxRecallResults);
        return { text: outcome.memories.length ? formatHits(outcome.memories) : `No memories found for: ${query}` };
      } catch (error) {
        return { text: `Failed to search memories: ${errorText(error)}` };
      }
    },
  });
}
