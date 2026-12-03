import { appendFileSync, mkdirSync, statSync } from "node:fs";

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { loadSettings, paths, type Settings } from "./config.js";
import { AccountChangedError, MemContextClient, NotAuthenticatedError, type TranscriptMessage } from "./api.js";
import { detectProject, normalizeProject } from "./project.js";
import { isFillerPrompt, readTranscript, stripInjected } from "./transcript.js";
import { appendLog, claimOwner, endTurn, revokeSession, isDenied, markDenied, loadSession, pruneSessions, readLog, saveSession, setPending, staleSessions, takePending, type SessionState } from "./session.js";
import { ingestSegments } from "./ingest.js";
import { accountFingerprint } from "./auth.js";
import { detectHarnessFromEnv, isHarness, normalizeEvent, PROFILES, type Harness, type HookEvent } from "./harness.js";
import { memoryIds, renderRecall, sanitizeBlock, sessionGuide } from "./render.js";
import { isAutomatedTranscript, isHelperPrompt, rolloutOrigin } from "./automated.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
export type HookPayload = Obj;

export interface HookInput {
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  prompt?: string;
  assistant?: string;
  source?: string;
  summary?: string;
  nativeEvent?: string;
}

const s = (v: Json | undefined): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const firstOf = (v: Json | undefined): string | undefined => (Array.isArray(v) ? s(v[0]) : s(v));
const isO = (v: Json | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Normalize the many stdin shapes (snake_case, camelCase, Cursor, Antigravity…) into one. */
export function normalizeInput(raw: Obj, env: NodeJS.ProcessEnv = process.env): HookInput {
  return {
    sessionId:
      s(raw.session_id) ?? s(raw.sessionId) ?? s(raw.conversation_id) ?? s(raw.conversationId) ?? s(raw.thread_id) ?? env.GROK_SESSION_ID ?? env.GEMINI_SESSION_ID,
    transcriptPath: s(raw.transcript_path) ?? s(raw.transcriptPath),
    cwd:
      s(raw.cwd) ??
      s(raw.workspaceRoot) ??
      firstOf(raw.workspace_roots) ??
      firstOf(raw.workspacePaths) ??
      env.CLAUDE_PROJECT_DIR ??
      env.CURSOR_PROJECT_DIR ??
      env.GROK_WORKSPACE_ROOT ??
      env.GEMINI_PROJECT_DIR ??
      env.GEMINI_CWD,
    prompt: s(raw.prompt) ?? s(raw.user_prompt) ?? s(raw.userPrompt) ?? s(raw.lastUserInput) ?? s(raw.initialPrompt) ?? (isO(raw.conversation) ? s(raw.conversation.userPrompt) : undefined),
    assistant:
      s(raw.last_assistant_message) ?? s(raw.lastAssistantMessage) ?? s(raw.prompt_response) ?? s(raw.text) ?? (isO(raw.conversation) ? s(raw.conversation.agentTextResponse) : undefined),
    source: s(raw.source) ?? s(raw.trigger) ?? s(raw.reason),
    summary: s(raw.compact_summary) ?? s(raw.summary),
    nativeEvent: s(raw.hook_event_name) ?? s(raw.hookEventName) ?? s(raw.event),
  };
}

export interface HookResult {
  /** JSON (or text) written to stdout. Empty means "print nothing". */
  stdout: string;
}

function log(message: string): void {
  try {
    mkdirSync(dirname(paths.log()), { recursive: true, mode: 0o700 });
    appendFileSync(paths.log(), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {
    // Logging must never break a hook.
  }
}

const NATIVE_NAMES: Record<HookEvent, string> = {
  "session-start": "SessionStart",
  prompt: "UserPromptSubmit",
  stop: "Stop",
  "pre-compact": "PreCompact",
  "post-compact": "PostCompact",
  "session-end": "SessionEnd",
  "post-tool": "PostToolUse",
};

/** Shape injected context for the harness. */
export function formatContext(harness: Harness, event: HookEvent, text: string, nativeEvent?: string): string {
  if (!text) return "";
  const profile = PROFILES[harness];
  switch (profile.output) {
    case "cursor":
      return JSON.stringify({ additional_context: text });
    case "copilot":
      return JSON.stringify({ additionalContext: text });
    case "inject-steps":
      return JSON.stringify({ injectSteps: [{ userMessage: text }] });
    case "none":
      return "";
    default: {
      let name = nativeEvent && /^[A-Z]/.test(nativeEvent) ? nativeEvent : NATIVE_NAMES[event];
      if (harness === "gemini-cli" && event === "prompt") name = "BeforeAgent";
      return JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: text } });
    }
  }
}

function isSkippablePrompt(prompt: string, settings: Settings): boolean {
  const p = prompt.trim();
  if (p.length < settings.minPromptChars) return true;
  if (/^[/!#]/.test(p)) return true; // slash commands, shell escapes, memory shortcuts
  return isFillerPrompt(p);
}

interface Ctx {
  /** Hook start time: deferred recall computed before the turn ended is dropped. */
  startedAt: number;
  /** Account memory is read for: the session owner, or (unclaimed session) whoever was signed in at hook start. */
  readAccount: string | null;
  harness: Harness;
  event: HookEvent;
  input: HookInput;
  settings: Settings;
  project?: string;
  client: MemContextClient;
  session: SessionState | null;
}

export async function runHook(harnessArg: string | undefined, eventArg: string | undefined, raw: Obj): Promise<HookResult> {
  // Cursor, Grok and Droid also load Claude Code plugins: their own MemContext plugin handles them.
  // (Hook-only variables, never exported in a normal terminal.)
  if (harnessArg === "claude-code" && (process.env.CURSOR_PROJECT_DIR || process.env.CURSOR_PLUGIN_ROOT || process.env.GROK_HOOK_EVENT || process.env.DROID_PLUGIN_ROOT)) return { stdout: "" };
  const harness: Harness = harnessArg && isHarness(harnessArg) ? harnessArg : (detectHarnessFromEnv() ?? "claude-code");
  const input = normalizeInput(raw);
  const event = normalizeEvent(eventArg ?? input.nativeEvent ?? "");
  if (!event) return { stdout: "" };
  // Events without a cwd fall back to the directory saved for this session.
  if (!input.cwd && input.sessionId) input.cwd = loadSession(harness, input.sessionId).cwd;
  // Policy comes from the checkout being worked in (worktree top; a subdirectory still sees the repo's config).
  const detected = detectProject(input.cwd);
  const settings = loadSettings(detected.workspace ?? input.cwd);
  // Unknown or vanished workspace: its opt-out cannot be checked, so nothing is uploaded.
  if (!input.cwd || !isDirectory(input.cwd)) settings.capture = false;
  // Record the opt-out durably before anything else (including the "disabled" early return).
  if (input.sessionId && (!settings.enabled || !settings.capture) && event !== "session-start" && !markDenied(harness, input.sessionId)) {
    // The opt-out could not be recorded durably (e.g. disk full). Deleting the session state frees
    // space instead of needing it, and drops "seen from start", so the session can never be claimed.
    // The owner record goes too, so nothing can claim the session later.
    revokeSession(harness, input.sessionId);
    return { stdout: "" };
  }
  if (!settings.enabled) return { stdout: "" };
  const project = settings.project ? normalizeProject(settings.project) : detected.name;
  const client = new MemContextClient({ client: harness });
  const session = input.sessionId ? loadSession(harness, input.sessionId) : null;
  if (session) {
    session.project = project ?? session.project;
    session.cwd = input.cwd ?? session.cwd;
    session.transcriptPath = input.transcriptPath ?? session.transcriptPath;
    const account = accountFingerprint();
    // Durable, atomic owner claim per native id. An existing saved binding (older state files) is
    // migrated as the claim, so it always wins over whoever is signed in now.
    // Ownership is claimed only when the session is first seen at its start. Seeing it first on a later
    // event means earlier turns were never checked (plugin installed mid-session, storage failure…), so
    // that session is never captured. Reading an existing claim needs no write.
    // Only a fresh conversation can establish ownership: startup, /new or /clear (no unseen earlier turns),
    // never resume/fork/compact of a transcript the plugin did not see start.
    if (event === "session-start" && (!input.source || /^(startup|new|clear)$/i.test(input.source))) session.observedFromStart = true;
    const owner = session.observedFromStart || session.account ? claimOwner(harness, session.sessionId, session.account ?? account) : claimOwner(harness, session.sessionId, null);
    session.account = owner ?? undefined;
    // A different owner blocks for good; no owner yet (signed out) just means nothing is uploaded now.
    if (owner && account && owner !== account) session.blocked = true;
    // Signed in but the claim couldn't be written: not a signed-out start, so no later account may take it.
    if (!owner && account && session.observedFromStart) session.blocked = true;
    // Once any event runs with capture off (opt-out or unknown workspace), the transcript holds turns
    // that must never be uploaded, so this session stays out of capture for good.
    if ((!settings.capture && event !== "session-start") || isDenied(harness, session.sessionId)) session.denied = true;
    // A session that was finalized (idle recovery) but is active again must be captured again.
    if (session.finalized && event !== "session-end") session.finalized = false;
  }
  // Another app's one-shot generator (a T3 Code title, a commit message…) or a Codex sub-agent thread: not the
  // user's conversation. Nothing is delivered to it and it is never captured.
  const origin = session ? classifyAutomated(harness, session, event, input) : "ok";
  // Withheld: a sub-agent thread or a generator turn gets nothing; a Codex thread whose origin isn't known yet
  // gets no recall, delayed context or handoff (its start block is the user's own memory; capture waits too).
  if (session && (origin === "automated" || (origin === "unknown" && (event === "prompt" || event === "post-tool" || event === "post-compact")))) {
    saveSession(session);
    log(`${harness} ${event}: ${origin === "automated" ? "automated or sub-agent session" : "origin not known yet"}, skipped`);
    return { stdout: harness === "cursor" && event === "prompt" ? JSON.stringify({ continue: true }) : harness === "antigravity" ? "{}" : "" };
  }
  const ctx: Ctx = { startedAt: Date.now(), readAccount: session?.account ?? accountFingerprint(), harness, event, input, settings, project, client, session };
  // Memory is read only for the session's owner while that account is signed in (no cross-account recall).
  const current = accountFingerprint();
  if (session && (event === "session-start" || event === "prompt" || event === "post-tool")) {
    if (!current) {
      saveSession(session); // keeps "seen from start" so the session can be claimed after sign-in
      if (event === "session-start" && PROFILES[harness].startInjection) {
        return { stdout: formatContext(harness, event, "<memcontext-guide>MemContext plugin is installed but not connected. Tell the user to run: npx memcontext-plugin login</memcontext-guide>", input.nativeEvent) };
      }
      saveSession(session);
      return { stdout: harness === "cursor" && event === "prompt" ? JSON.stringify({ continue: true }) : harness === "antigravity" ? "{}" : "" };
    }
    // Owned by another account (or blocked): nothing. Unclaimed (e.g. a resumed session the plugin
    // never saw start): memory may be read for the signed-in user, but capture stays off.
    if (session.blocked || (session.account && session.account !== current)) {
      saveSession(session);
      return { stdout: harness === "cursor" && event === "prompt" ? JSON.stringify({ continue: true }) : harness === "antigravity" ? "{}" : "" };
    }
  }
  // Persist before any network wait, so a revocation during the wait invalidates this exact incarnation.
  // If it can't be bound to disk, this hook does nothing (fail closed).
  if (session && !saveSession(session)) {
    log(`${harness} ${event}: session state not saved, skipping`);
    return { stdout: harness === "cursor" && event === "prompt" ? JSON.stringify({ continue: true }) : harness === "antigravity" ? "{}" : "" };
  }
  try {
    const out = await dispatch(ctx);
    // Antigravity requires a JSON object on stdout for every hook.
    return { stdout: out || (harness === "antigravity" ? "{}" : "") };
  } catch (error) {
    if (error instanceof NotAuthenticatedError) {
      log(`${harness} ${event}: not connected`);
      if (event === "session-start" && PROFILES[harness].startInjection) {
        return { stdout: formatContext(harness, event, "<memcontext-guide>MemContext plugin is installed but not connected. Tell the user to run: npx memcontext-plugin login</memcontext-guide>", input.nativeEvent) };
      }
      return { stdout: "" };
    }
    log(`${harness} ${event}: ${(error as Error).message}`);
    return { stdout: "" };
  } finally {
    if (session) saveSession(session);
  }
}

/**
 * Updates the session's automation state from this event. A known generator template counts only as the
 * session's first prompt (and only for that turn: a later prompt means a person is talking). Codex threads are
 * checked against their rollout header until it is known.
 */
function classifyAutomated(harness: Harness, session: SessionState, event: HookEvent, input: HookInput): "ok" | "automated" | "unknown" {
  if (event === "prompt" && input.prompt) {
    session.helper = !session.prompted && isHelperPrompt(input.prompt) ? true : undefined;
    session.helperAt = Math.max(Date.now(), (session.helperAt ?? 0) + 1);
    session.prompted = true;
  }
  if (harness === "codex" && !session.automated && session.origin !== "user") {
    const path = input.transcriptPath ?? session.transcriptPath;
    const origin = path ? rolloutOrigin(path) : "user";
    if (origin === "subagent") session.automated = true;
    else if (origin === "user" && path) session.origin = "user";
    else if (origin === "unknown") return session.helper ? "automated" : "unknown";
  }
  return session.automated || session.helper ? "automated" : "ok";
}

async function dispatch(ctx: Ctx): Promise<string> {
  switch (ctx.event) {
    case "session-start":
      return onSessionStart(ctx);
    case "prompt":
      return onPrompt(ctx);
    case "post-tool":
      return onPostTool(ctx);
    case "stop":
      // Recall deferred to a post-tool hook expires with the turn it belonged to.
      if (ctx.session && PROFILES[ctx.harness].deferred) endTurn(ctx.session);
      await capture(ctx, false);
      return "";
    case "pre-compact":
      await capture(ctx, true);
      // Claude Code uses PreCompact stdout as extra instructions for the summary (Codex ignores it).
      return ctx.harness === "claude-code" ? COMPACT_INSTRUCTIONS : "";
    case "post-compact":
      await onPostCompact(ctx);
      return "";
    case "session-end":
      // Hosts give SessionEnd ~1.5–10 s; anything unsent is finalized at the next session start.
      // Only a fully accepted upload finalizes; otherwise recovery retries it later.
      // Claude Code gives plugin SessionEnd hooks ~1.5 s in total, Codex ≤ 3 s; recovery covers the rest.
      if ((await capture(ctx, true, 1200)) && ctx.session) ctx.session.finalized = true;
      return "";
  }
}

async function onSessionStart(ctx: Ctx): Promise<string> {
  const { harness, settings, session } = ctx;
  let out = "";
  const profile = PROFILES[harness];
  if (settings.injectOnStart && (profile.startInjection || profile.deferred)) {
    // After /clear or compaction the model lost what it saw; allow re-showing everything.
    if (session && (ctx.input.source === "compact" || ctx.input.source === "clear")) {
      session.shown = [];
      session.shownResetAt = Date.now();
    }
    const res = await ctx.client.context({ project: ctx.project, maxTokens: settings.startTokens, timeoutMs: 7000, expectAccount: ctx.readAccount });
    if (accountFingerprint() !== ctx.readAccount) return ""; // switched while in flight
    if (session) session.shown.push(...memoryIds(res));
    const text = `${sanitizeBlock(res.text)}\n\n${sessionGuide(ctx.project)}`;
    if (PROFILES[harness].startInjection) out = formatContext(harness, "session-start", text, ctx.input.nativeEvent);
    else if (session && PROFILES[harness].deferred) setPending(session, "pendingStart", text);
  }
  // Recovery of crashed sessions runs in a detached process, off the agent's critical path.
  startRecovery(ctx.input.sessionId);
  return out;
}

async function recall(ctx: Ctx, prompt: string): Promise<string> {
  const { session, settings } = ctx;
  const key = createHash("sha1").update(prompt.trim().toLowerCase()).digest("hex").slice(0, 16);
  if (session?.recent?.[key]) return "";
  const res = await ctx.client.context({ query: stripInjected(prompt), project: ctx.project, maxTokens: settings.promptTokens, exclude: session?.shown, timeoutMs: settings.recallTimeoutMs, expectAccount: ctx.readAccount });
  if (accountFingerprint() !== ctx.readAccount) return ""; // switched while in flight
  const shown = new Set(session?.shown ?? []);
  const { text, ids } = renderRecall(res, shown, { maxTokens: settings.promptTokens, project: ctx.project });
  if (session) {
    session.shown.push(...ids);
    session.recent = { ...(session.recent ?? {}), [key]: Date.now() };
  }
  return text;
}

async function onPrompt(ctx: Ctx): Promise<string> {
  const { harness, input, settings, session } = ctx;
  const profile = PROFILES[harness];
  const prompt = input.prompt;
  const proceed = harness === "cursor" ? JSON.stringify({ continue: true }) : "";
  // Always keep a local log too: some transcripts are missing turns or in formats we cannot read.
  if (prompt && session && settings.capture) {
    appendLog(harness, session.sessionId, { role: "user", content: stripInjected(prompt).slice(0, 8000), at: new Date().toISOString() });
  }
  if (!prompt || !settings.recallOnPrompt || isSkippablePrompt(prompt, settings)) return proceed;
  // No way to deliver it this turn (Copilot): don't spend an API call.
  if (!profile.promptInjection && !profile.deferred) return proceed;
  const text = await recall(ctx, prompt);
  if (!text) return proceed;
  if (!profile.promptInjection) {
    if (session) setPending(session, "pendingRecall", text, true, ctx.startedAt);
    return proceed;
  }
  return formatContext(harness, "prompt", text, input.nativeEvent);
}

/** Cursor / Grok / Augment can only add context after a tool call: deliver what is pending, exactly once. */
function onPostTool(ctx: Ctx): string {
  if (!ctx.session || ctx.session.blocked || ctx.session.automated || ctx.session.helper) return "";
  // Deliver only to the account that produced it (not after logout or a switch).
  const current = accountFingerprint();
  if (!current || current !== ctx.session.account) return "";
  const pending = takePending(ctx.session);
  return pending ? formatContext(ctx.harness, "post-tool", pending, ctx.input.nativeEvent) : "";
}

const COMPACT_INSTRUCTIONS =
  "MemContext: end the summary with one line that starts with \"In progress:\" stating the current goal, what is done, and the next concrete step (files, commands). It is saved as the project's handoff note for the next session.";

/**
 * The session's conversation: the harness transcript (plus the Stop payload's reply when the file
 * lags) or the local prompt/reply log, whichever holds more. Shared by capture and crash recovery.
 */
export function sessionMessages(harness: string, sessionId: string, transcriptPath?: string, reply?: string): { messages: TranscriptMessage[]; source: "file" | "log" } {
  const fromFile = transcriptPath ? readTranscript(transcriptPath) : [];
  const text = reply ? stripInjected(reply).slice(0, 8000) : "";
  const last = fromFile[fromFile.length - 1];
  if (fromFile.length && text && !(last?.role === "assistant" && last.content.slice(0, 200) === text.slice(0, 200))) {
    fromFile.push({ role: "assistant", content: text });
  }
  const fromLog = readLog(harness, sessionId);
  return fromFile.length >= fromLog.length && fromFile.length ? { messages: fromFile, source: "file" } : { messages: fromLog, source: "log" };
}

function collectMessages(ctx: Ctx): TranscriptMessage[] {
  const { session, input, harness } = ctx;
  if (!session) return [];
  const { messages, source } = sessionMessages(harness, session.sessionId, input.transcriptPath ?? session.transcriptPath, input.assistant);
  // Switching between transcript and log changes segment contents: re-send from the start (the server dedupes chunks).
  if (session.source && session.source !== source) {
    session.ackedSegments = 0;
    session.sentCount = 0;
  }
  session.source = source;
  return messages;
}

/** Returns true when everything up to now is accepted by the server. */
async function capture(ctx: Ctx, final: boolean, timeoutMs?: number): Promise<boolean> {
  const { session, input, harness, settings } = ctx;
  // Live eligibility: only sessions seen from a fresh start (state that a failed opt-out deletes).
  if (!session || !settings.capture || session.blocked || session.denied || !session.observedFromStart) return false;
  // Upload only as the session's confirmed owner, while that account is signed in.
  if (!session.account || accountFingerprint() !== session.account) return false;
  if (input.assistant) {
    appendLog(harness, session.sessionId, { role: "assistant", content: stripInjected(input.assistant).slice(0, 8000), at: new Date().toISOString() });
  }
  if (session.automated) return true;
  // A Codex thread whose rollout header can't be read yet may be a sub-agent: nothing is sent until it is known.
  const rollout = input.transcriptPath ?? session.transcriptPath;
  if (harness === "codex" && session.origin !== "user" && rollout) {
    const origin = rolloutOrigin(rollout);
    if (origin === "subagent") {
      session.automated = true;
      return true;
    }
    if (origin === "unknown") return false;
    session.origin = "user";
  }
  const messages = collectMessages(ctx);
  if (!messages.length) return true;
  // A generator session another app started (decided from the whole transcript each time, never sticky).
  if (isAutomatedTranscript(messages)) {
    log(`${harness} capture: automated session, not uploaded`);
    return true;
  }
  if (!final && messages.length <= session.sentCount) return true;
  const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
  let progress;
  try {
    // Bound to the account the session was captured under; a switch mid-upload stops it.
    progress = await ingestSegments(ctx.client, {
      sessionId: session.sessionId,
      messages,
      project: ctx.project,
      final,
      acked: session.ackedSegments ?? 0,
      timeoutMs,
      deadline,
      account: session.account ?? null,
      allowed: () => stillEligible(harness, session.sessionId, ctx.input.cwd),
    });
  } catch (error) {
    if (error instanceof AccountChangedError) session.blocked = true;
    throw error;
  }
  session.ackedSegments = progress.acked;
  // Deferred/limited uploads are retried on the next hook instead of being marked as sent.
  if (progress.complete) session.sentCount = messages.length;
  log(`${harness} ingest msgs=${messages.length} complete=${progress.complete} final=${final}`);
  return progress.complete;
}

/** Live consent check right before a request: state still present and fresh-start, no opt-out, policy still on. */
function stillEligible(harness: string, sessionId: string, cwd: string | undefined): boolean {
  if (!cwd || !isDirectory(cwd) || isDenied(harness, sessionId)) return false;
  const now = loadSession(harness, sessionId);
  const policy = loadSettings(detectProject(cwd).workspace ?? cwd);
  return Boolean(now.observedFromStart) && !now.denied && !now.blocked && !now.automated && policy.enabled && policy.capture;
}

async function onPostCompact(ctx: Ctx): Promise<void> {
  // Same privacy filter as transcripts: no injected memory blocks, no <private> spans.
  const summary = ctx.input.summary ? stripInjected(ctx.input.summary).trim() : "";
  if (ctx.session) {
    ctx.session.shown = [];
    ctx.session.shownResetAt = Date.now();
  }
  if (!summary || summary.length < 80 || !ctx.settings.capture || !ctx.session || ctx.session.blocked || ctx.session.denied || ctx.session.automated || ctx.session.helper) return;
  if (!ctx.session.observedFromStart || !stillEligible(ctx.harness, ctx.session.sessionId, ctx.input.cwd)) return;
  // A compaction summary is the best signal of "where we are"; keep it as the project's handoff.
  const line = summary.split("\n").find((l) => /^\W*in[\s-]?progress\s*:/i.test(l));
  const content = line ? line.replace(/^\W*/, "").slice(0, 3500) : `In progress (auto-saved at compaction): ${summary.slice(0, 3000)}`;
  await ctx.client.setHandoff({ content, project: ctx.project, expectAccount: ctx.session?.account ?? null });
}

const STALE_MS = 60 * 60_000;

function startRecovery(currentSessionId?: string): void {
  // Only from the bundled runner (never re-spawn an arbitrary host binary).
  if (process.env.MEMCONTEXT_NO_RECOVERY || !process.argv[1]?.endsWith("hook.cjs")) return;
  pruneSessions();
  if (!staleSessions(STALE_MS).some((s) => s.sessionId !== currentSessionId)) return;
  try {
    spawn(process.execPath, [process.argv[1], "--recover", currentSessionId ?? ""], { detached: true, stdio: "ignore", env: process.env }).unref();
  } catch (error) {
    log(`recovery spawn: ${(error as Error).message}`);
  }
}

/**
 * Finalize sessions idle for an hour that never sent SessionEnd (crash, closed terminal).
 * Only under the same account they were captured with, and only when capture is allowed there.
 * Runs in a detached process started by session-start (`hook.cjs --recover`).
 */
export async function recoverStaleSessions(currentSessionId: string | undefined, budgetMs = 30_000): Promise<number> {
  const deadline = Date.now() + budgetMs;
  const account = accountFingerprint();
  let done = 0;
  // Filter eligibility first so ineligible sessions can never starve eligible ones.
  const stale = staleSessions(STALE_MS)
    // Durable opt-out markers are checked before any transcript is read.
    .filter((s) => s.sessionId !== currentSessionId && s.account === account && !s.blocked && !s.denied && !s.automated && !isDenied(s.harness, s.sessionId))
    // A Codex thread whose origin still can't be told waits for a later pass without taking a slot from others.
    .filter((s) => !(s.harness === "codex" && s.origin !== "user" && s.transcriptPath && rolloutOrigin(s.transcriptPath) === "unknown"))
    .slice(0, 5);
  for (const s of stale) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    // A verified workspace is required: its opt-out must be checkable before anything is read or sent.
    if (!s.cwd || !isDirectory(s.cwd) || !s.observedFromStart) continue;
    // Same authoritative owner as foreground capture (migrating an older saved binding).
    const owner = claimOwner(s.harness, s.sessionId, s.account ?? null);
    if (!owner || owner !== account) continue;
    s.account = owner;
    try {
      const settings = loadSettings(detectProject(s.cwd).workspace ?? s.cwd);
      if (settings.enabled && settings.capture) {
        // Automated generator or sub-agent sessions are never sent (also when only recovery sees them); a Codex
        // thread whose header still can't be read waits for a later pass.
        const origin = s.harness === "codex" && s.origin !== "user" && s.transcriptPath ? rolloutOrigin(s.transcriptPath) : "user";
        if (origin === "unknown") continue; // changed since the filter above
        const picked = sessionMessages(s.harness, s.sessionId, s.transcriptPath);
        if (origin === "subagent") s.automated = true;
        const messages = s.automated || isAutomatedTranscript(picked.messages) ? [] : picked.messages;
        if (s.source && s.source !== picked.source) {
          s.ackedSegments = 0;
          s.sentCount = 0;
        }
        // Source and its checkpoint are saved together.
        s.source = picked.source;
        if (messages.length) {
          const progress = await ingestSegments(new MemContextClient({ client: s.harness }), {
            sessionId: s.sessionId,
            messages,
            project: s.project,
            final: true,
            acked: s.ackedSegments ?? 0,
            deadline,
            account: s.account ?? null,
            // Re-checked before every request: the session may have resumed or opted out meanwhile.
            allowed: () => {
              const now = loadSession(s.harness, s.sessionId);
              const policy = loadSettings(detectProject(s.cwd).workspace ?? s.cwd);
              return now.lastSeen === s.lastSeen && Boolean(now.observedFromStart) && !now.denied && !now.blocked && !isDenied(s.harness, s.sessionId) && policy.enabled && policy.capture;
            },
          });
          // Keep acknowledged segments even when this pass ran out of time; the count only after acceptance.
          s.ackedSegments = progress.acked;
          if (!progress.complete) {
            saveSession(s);
            continue;
          }
          s.sentCount = messages.length;
        }
      }
      s.finalized = true;
      saveSession(s);
      done++;
    } catch (error) {
      if (error instanceof AccountChangedError) {
        s.blocked = true;
        saveSession(s);
      }
      log(`recover ${s.harness}: ${(error as Error).message}`);
    }
  }
  return done;
}
