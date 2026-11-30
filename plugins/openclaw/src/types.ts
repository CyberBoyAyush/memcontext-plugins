// Minimal structural types for the OpenClaw plugin SDK surface this plugin uses
// (openclaw/plugin-sdk: https://docs.openclaw.ai/plugins/hooks/reference.md). Kept local so the
// published bundle has no dependency on the openclaw package.

export interface PluginLogger {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface AgentContext {
  /** Host-minted; "owner-private" only for the owner's direct chat. */
  memoryAudience?: MemoryAudience;
  /** Channel-originated runs: who sent it and whether the host verified them as the owner. */
  senderId?: string;
  channel?: string;
  messageProvider?: string;
  senderIsOwner?: boolean;
  requester?: { senderIsOwner?: boolean };
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  /** "user", "heartbeat", "cron" or "memory". */
  trigger?: string;
}

export interface BeforePromptBuildEvent {
  prompt: string;
  messages: unknown[];
  /** Current request before history projection, when the harness supplies it. */
  currentUserMessage?: string;
}

export interface BeforePromptBuildResult {
  prependContext?: string;
  appendSystemContext?: string;
}

export interface AgentEndEvent {
  messages: unknown[];
  success: boolean;
}

export interface BeforeCompactionEvent {
  messageCount: number;
  messages?: unknown[];
  sessionFile?: string;
}

export interface AfterCompactionEvent {
  messageCount: number;
  compactedCount: number;
  sessionFile?: string;
}

export interface BeforeResetEvent {
  messages?: unknown[];
}

export interface SessionEndEvent {
  sessionId: string;
  sessionKey?: string;
}

export interface SessionContext {
  sessionId: string;
  sessionKey?: string;
}

export interface HookMap {
  before_prompt_build: (event: BeforePromptBuildEvent, ctx: AgentContext) => Promise<BeforePromptBuildResult | undefined>;
  agent_end: (event: AgentEndEvent, ctx: AgentContext) => Promise<void>;
  before_compaction: (event: BeforeCompactionEvent, ctx: AgentContext) => Promise<void>;
  after_compaction: (event: AfterCompactionEvent, ctx: AgentContext) => Promise<void>;
  before_reset: (event: BeforeResetEvent, ctx: AgentContext) => Promise<void>;
  session_end: (event: SessionEndEvent, ctx: SessionContext) => Promise<void>;
  gateway_stop: (event: unknown, ctx: unknown) => Promise<void>;
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
}

/** Host-minted memory audience (OpenClaw memory contract); absent when the host can't prove one. */
export type MemoryAudience = { kind: "owner-private"; agentId: string } | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };

export interface ToolContext {
  sessionId?: string;
  memoryAudience?: MemoryAudience;
  senderIsOwner?: boolean;
  messageChannel?: string;
  requesterSenderId?: string;
  deliveryContext?: unknown;
  sessionKey?: string;
  agentId?: string;
  workspaceDir?: string;
}

export interface ToolDefinition<P> {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, params: P): Promise<ToolResult>;
}

export interface CommandDefinition {
  name: string;
  description: string;
  acceptsArgs?: boolean;
  requireAuth?: boolean;
  handler: (ctx: { args?: string; senderIsOwner?: boolean; isAuthorizedSender?: boolean; senderId?: string }) => Promise<{ text: string }>;
}

export interface CommandLike {
  command(name: string): CommandLike;
  description(text: string): CommandLike;
  argument?(spec: string, description?: string): CommandLike;
  action(handler: (...args: unknown[]) => void | Promise<void>): CommandLike;
}

export interface OpenClawPluginApi {
  pluginConfig?: Record<string, unknown>;
  logger: PluginLogger;
  on<K extends keyof HookMap>(hookName: K, handler: HookMap[K], opts?: { priority?: number; timeoutMs?: number }): void;
  /** A factory runs per agent session and may return null to omit the tool there. */
  registerTool<P>(tool: ToolDefinition<P> | ((ctx: ToolContext) => ToolDefinition<P> | null), opts?: { name?: string }): void;
  registerCommand(command: CommandDefinition): void;
  registerCli(registrar: (ctx: { program: unknown }) => void, opts?: { commands?: string[] }): void;
  registerService?(service: { id: string; start(): void; stop(): void | Promise<void> }): void;
}
