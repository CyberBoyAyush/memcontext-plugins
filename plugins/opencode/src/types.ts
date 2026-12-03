// Minimal structural types for the OpenCode plugin APIs this plugin touches.
// V2: @opencode/plugin (https://opencode.ai/docs/build/plugins/server.md)
// V1 / Kilo: @opencode-ai/plugin, @kilocode/plugin (https://opencode.ai/v1/docs/plugins.md)
// Kept local so the bundle has no runtime dependency on either package.

export interface Registration {
  dispose(): Promise<void>;
}

// ---------- V2 ----------

export interface V2SystemPart {
  type: "text";
  text: string;
}

export interface V2PromptEvent {
  readonly sessionID: string;
  /** Id of the user message this prompt creates (OpenCode 2.4+). */
  readonly messageID?: string;
  prompt: { text: string };
}

/** One outgoing model message (`@opencode/ai` Message); user messages keep their stored message id. */
export interface V2RequestMessage {
  id?: string;
  role: string;
  content: unknown;
}

export interface V2ContextEvent {
  readonly sessionID: string;
  system: V2SystemPart[];
  /** Outgoing messages (OpenCode 2.x); edits affect only this request, never stored history. */
  messages?: V2RequestMessage[];
}

/** The parts of Session.Info this plugin reads. */
export interface V2SessionInfo {
  id?: string;
  parentID?: string;
  title?: string;
}

export interface V2ToolInfo {
  readonly id: string;
  options?: Record<string, unknown>;
}

export interface V2ToolEditor {
  get(id: string): V2ToolInfo | undefined;
  update(id: string, update: (tool: { options?: Record<string, unknown> }) => void): void;
}

export interface V2McpRemoteConfig {
  type: "remote";
  url: string;
  disabled?: boolean;
}

export type V2McpConfig = V2McpRemoteConfig | { type: "local"; command: readonly string[] };

export interface V2McpEditor {
  list(): readonly (readonly [string, V2McpConfig])[];
  get(name: string): V2McpConfig | undefined;
  set(name: string, config: V2McpConfig): void;
}

export interface V2SkillInfo {
  id: string;
  name: string;
  description?: string;
  path: string;
  content: string;
}

export interface V2SkillEditor {
  get(id: string): V2SkillInfo | undefined;
  add(skill: V2SkillInfo): void;
}

export interface V2UserMessage {
  type: "user";
  id: string;
  text: string;
  metadata?: Record<string, unknown>;
  time?: { created?: number | string };
}

export interface V2AssistantMessage {
  type: "assistant";
  id: string;
  content: ReadonlyArray<{ type: string; text?: string }>;
  time?: { created?: number | string };
}

/** Compaction entries carry a status ("running" | "completed" | "failed"); other kinds are skipped. */
export type V2SessionMessage = V2UserMessage | V2AssistantMessage | { type: string; id: string; status?: string; time?: { created?: number | string } };

export type V2EventType = "session.text.ended" | "session.inbox.enqueued" | "session.inbox.delivered" | "session.execution.interrupted" | "session.execution.failed" | "session.compaction.started" | "session.compaction.failed" | "session.step.started" | "session.execution.succeeded" | "session.compaction.ended" | "session.moved" | "session.deleted";

export interface V2Event {
  id?: string;
  type: string;
  location?: { directory?: string };
  /** `{ sessionID, … }` for session events; narrowed at runtime. */
  data?: unknown;
}

export interface V2Hooks {
  prompt: V2PromptEvent;
  context: V2ContextEvent;
  compaction: V2ContextEvent;
}

export interface V2Context {
  readonly location: { directory: string };
  readonly options: Record<string, unknown>;
  readonly session: {
    hook<K extends keyof V2Hooks>(name: K, callback: (event: V2Hooks[K]) => Promise<void> | void): Promise<Registration>;
    context(input: { sessionID: string }): Promise<readonly V2SessionMessage[]>;
    get?(input: { sessionID: string }): Promise<V2SessionInfo | { data?: V2SessionInfo } | undefined>;
  };
  readonly mcp: { transform(callback: (editor: V2McpEditor) => void): Promise<Registration> };
  readonly skill: { transform(callback: (editor: V2SkillEditor) => void): Promise<Registration> };
  readonly tool?: {
    list(): Promise<readonly V2ToolInfo[]>;
    transform(callback: (editor: V2ToolEditor) => void): Promise<Registration>;
  };
  readonly event: { subscribe<T extends V2EventType>(options: { types?: readonly T[]; signal?: AbortSignal }): AsyncIterable<V2Event> };
}

export type V2Cleanup = () => Promise<void> | void;

// ---------- V1 / Kilo ----------

export interface V1TextPart {
  id?: string;
  sessionID?: string;
  messageID?: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  ignored?: boolean;
}

export interface V1MessageInfo {
  id: string;
  role: string;
  /** `true` on a V1 compaction summary (assistant); an object on user messages. */
  summary?: unknown;
  time?: { created?: number };
}

export interface V1MessageWithParts {
  info: V1MessageInfo;
  parts: V1TextPart[];
}

export interface V1Client {
  session: {
    messages(options: { path: { id: string } }): Promise<{ data?: V1MessageWithParts[] } | V1MessageWithParts[] | undefined>;
    get?(options: { path: { id: string } }): Promise<{ data?: V2SessionInfo } | V2SessionInfo | undefined>;
  };
}

export interface V1Input {
  client: V1Client;
  directory?: string;
  worktree?: string;
}

export interface V1Config {
  mcp?: Record<string, { type: string; url?: string; enabled?: boolean }>;
  skills?: { paths?: string[]; urls?: string[] };
}

export interface V1Event {
  type: string;
  properties?: Record<string, unknown>;
}

export interface V1Hooks {
  config?: (config: V1Config) => Promise<void>;
  event?: (input: { event: V1Event }) => Promise<void>;
  "chat.message"?: (
    input: { sessionID: string; messageID?: string },
    output: { message: { id: string; sessionID?: string }; parts: V1TextPart[] },
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (input: { sessionID?: string }, output: { system: string[] }) => Promise<void>;
  "experimental.session.compacting"?: (input: { sessionID: string }, output: { context: string[]; prompt?: string }) => Promise<void>;
  dispose?: () => Promise<void>;
}
