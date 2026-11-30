// Minimal structural subset of `@ampcode/plugin` (https://ampcode.com/docs/plugin-api).

export type ThreadID = `T-${string}`;

export interface ThreadTextBlock {
  type: "text";
  text: string;
}

export interface ThreadMessage {
  role: "user" | "assistant" | "info";
  id: number | string;
  createdAt?: string;
  content: ReadonlyArray<ThreadTextBlock | { type: string }>;
}

export interface ThreadMessagesOptions {
  full?: boolean;
  from?: "start" | "end";
  offset?: number;
  limit?: number;
}

export interface PluginThread {
  id: ThreadID;
  messages?(options?: ThreadMessagesOptions): Promise<ThreadMessage[]>;
}

export interface AgentStartEvent {
  thread: { id: ThreadID };
  message: string;
}

export interface AgentStartResult {
  message?: { content: string; display?: boolean };
}

export interface AgentEndEvent {
  thread: { id: ThreadID };
  message: string;
  status: "done" | "error" | "cancelled";
  messages: ThreadMessage[];
}

export interface PluginEventContext {
  thread: PluginThread;
  logger: { log(...args: unknown[]): void };
}

export interface Subscription {
  unsubscribe(): void;
}

export interface PluginAPI {
  logger: { log(...args: unknown[]): void };
  // Older Amp CLIs lack some members; the plugin feature-detects them.
  system?: { readonly workspaceRoot?: string | null; readonly cacheDirectory?: string };
  helpers?: { filePathFromURI?(uri: string): string };
  on(event: "agent.start", handler: (event: AgentStartEvent, ctx: PluginEventContext) => Promise<AgentStartResult> | AgentStartResult): Subscription;
  on(event: "agent.end", handler: (event: AgentEndEvent, ctx: PluginEventContext) => Promise<void> | void): Subscription;
  registerSkill?(definition: { path: string; listed?: boolean }): Promise<Subscription>;
  onDispose?(callback: () => void | Promise<void>): Subscription;
}
