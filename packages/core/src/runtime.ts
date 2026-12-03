import { createHash, randomBytes } from "node:crypto";
import { loadSettings, type Settings } from "./config.js";
import { AccountChangedError, MemContextClient, NotAuthenticatedError, type TranscriptMessage } from "./api.js";
import { detectProject } from "./project.js";
import { isFillerPrompt, MAX_MESSAGE_CHARS, stripInjected } from "./transcript.js";
import { memoryIds, renderRecall, sanitizeBlock, sessionGuide } from "./render.js";
import { ingestSegments } from "./ingest.js";
import { isAutomatedTranscript, isHelperPrompt } from "./automated.js";
import { claimOwner, dropPendingFinal, dropSeen, isDenied, loadAdmitted, loadChecked, saveAdmitted, saveChecked, seenWhere, listPendingFinals, pendingGeneration, loadSession, markDenied, markSeen, savePendingFinal, updatePendingFinal } from "./session.js";

/** Strip our injected blocks and clip deterministically (the API refuses oversized messages, which would stall a segment forever). */
function cleanMessages(messages: TranscriptMessage[]): TranscriptMessage[] {
  const clean: TranscriptMessage[] = [];
  for (const m of messages) {
    const stripped = stripInjected(m.content);
    const content = stripped.length > MAX_MESSAGE_CHARS ? `${stripped.slice(0, MAX_MESSAGE_CHARS)}…` : stripped;
    if (content) clean.push({ ...m, content });
  }
  return clean;
}

/** Same normalization as captured user turns (injected blocks stripped, clipped, trimmed). */
const promptKey = (text: string): string => {
  const clean = cleanMessages([{ role: "user", content: text }])[0]?.content.trim() ?? "";
  return createHash("sha256").update(clean).digest("hex").slice(0, 16);
};

/**
 * strictTurns state shared by every runtime in this process (a session can move between workspace
 * instances): user turns already checked, and admitted prompts not yet matched to a turn.
 */
const strictSessions = new Map<string, { checked?: Map<string, number>; unconsumed: Map<string, number>; admittedIds: Set<string>; usesIds?: boolean; steps?: number; loaded?: boolean; persistedAdmits?: Set<string>; precomputes?: number; startedRow?: string; unresolved?: Set<string>; stepIds?: Set<string>; eventIds?: string[] }>();
/** Use one unit of a counted proof; false when none is left. */
const take = (map: Map<string, number>, key: string): boolean => {
  const n = map.get(key) ?? 0;
  if (n <= 0) return false;
  if (n === 1) map.delete(key);
  else map.set(key, n - 1);
  return true;
};
const strictFor = (client: string, id: string) => {
  const key = `${client}\u0000${id}`;
  let v = strictSessions.get(key);
  if (!v) strictSessions.set(key, (v = { unconsumed: new Map(), admittedIds: new Set() }));
  return v;
};

/**
 * Earlier unsent messages first, then the current view. By host message id when every message has one
 * (newer content of the same message wins); otherwise the current view alone.
 */
function mergeBase(base: TranscriptMessage[] | undefined, current: TranscriptMessage[]): TranscriptMessage[] {
  if (!base?.length) return current;
  if (![...base, ...current].every((m) => m.id)) return current;
  const latest = new Map(current.map((m) => [m.id, m]));
  const merged = base.map((m) => latest.get(m.id) ?? m);
  const seen = new Set(base.map((m) => m.id));
  return [...merged, ...current.filter((m) => !seen.has(m.id))];
}

/** Pending records being replayed right now in this process (a second runtime skips them). */
const replaying = new Set<string>();

/** Denials that could not be persisted, shared by every runtime in this process (e.g. OpenClaw workspaces). */
const processDenied = new Set<string>();
const deniedInProcess = (client: string, id: string) => processDenied.has(`${client}\u0000${id}`);
function denyInProcess(client: string, id: string): void {
  processDenied.add(`${client}\u0000${id}`);
}

export const NOT_CONNECTED_HINT =
  "<memcontext-guide>MemContext plugin is installed but not connected. Tell the user to run: npx memcontext-plugin login</memcontext-guide>";

const RECENT_TTL_MS = 10 * 60_000;

export interface RuntimeOptions {
  /** Harness id, stored as the memory `client` (e.g. "opencode"). */
  client: string;
  /** Working directory used for project detection and per-repo settings. */
  cwd?: string;
  /** Fixed project name; wins over settings and git detection. */
  project?: string;
  /** Overrides on top of ~/.memcontext/settings.json, the repo config and env. */
  settings?: Partial<Settings>;
  /** Custom API client (e.g. one built from plugin config). */
  api?: MemContextClient;
  /** Extra line(s) appended inside the session guide (a function is read each time the guide is built). */
  guideSuffix?: string | (() => string | undefined);
  /** Budget for the session-start fetch. */
  startTimeoutMs?: number;
  log?: (message: string) => void;
  /**
   * Every user turn added after this process first captured the session must be a prompt its own hook
   * admitted (OpenCode V2: a session can move to another workspace, gain turns there, and come back).
   */
  strictTurns?: boolean;
  /** Record namespace for ownership/consent (defaults to `client`); keeps sessions bound when a label option changes. */
  storeAs?: string;
  /**
   * Whether a session may be captured at all (e.g. not a sub-agent): true / false, or undefined when it can't be
   * told right now. Checked before replaying a saved final; a final is replayed only when the session is
   * confirmed eligible now, or was confirmed when saved (see markEligible) and isn't confirmed ineligible now.
   */
  eligibility?: (sessionId: string) => Promise<boolean | undefined>;
  /** Sub-agent sessions may be captured (plugin option); a saved sub-agent final replays only while this holds. */
  subagents?: boolean;
}

interface LiveSession {
  /** Account the session started under; a different account gets a fresh, upload-blocked state. */
  account: string | null;
  blocked: boolean;
  shown: Set<string>;
  recent: Map<string, number>;
  start?: Promise<string>;
  startDelivered: boolean;
  sentCount: number;
  /** Content signature of the last accepted upload (a reply that grows keeps the same message count). */
  sentSig?: string;
  finalSig?: string;
  /** Finalizes a quiet session so the server releases its trailing chunk (hosts that stay open for days). */
  idleTimer?: ReturnType<typeof setTimeout>;
  acked: number;
  finalCount?: number;
  /** Whether the most recent final upload was fully accepted. */
  finalOk?: boolean;
  last: TranscriptMessage[];
  queue: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  load?: () => Promise<TranscriptMessage[]> | TranscriptMessage[];
  loading?: Promise<void>;
  /** Messages of an unsent final from an earlier process, kept in front of every upload until acknowledged. */
  base?: TranscriptMessage[];
  baseGeneration?: string;
  /** Prompts admitted by this process: a first snapshot may hold up to this many user turns. */
  prompts: Set<string>;
  /** strictTurns: the latest snapshot passed the per-message check (required for compaction authorizations and handoffs). */
  proven?: boolean;
  /** First seen in this process without a "seen fresh" record (strictTurns checks its first snapshot too). */
  freshHere: boolean;
  /** No owner record existed when this process first saw the session: its first capture must be a fresh conversation. */
  unverified: boolean;
  /** Another app's one-shot generator session (see isHelperPrompt): no memory, never captured. */
  automated?: boolean;
}

const race = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });

/** Resolve within `ms` or fall back; never rejects. */
export const withTimeout = race;

/**
 * In-process memory runtime for plugins that live inside the agent (OpenCode, OpenClaw, Amp…).
 * Same behavior as the stdin hook runner, with session state kept in memory. Never throws.
 */
export class MemoryRuntime {
  readonly project?: string;
  private workspace?: string;
  readonly api: MemContextClient;
  private readonly sessions = new Map<string, LiveSession>();
  /** Sessions blocked by an account switch stay blocked even after end() (same native id must not upload). */
  private readonly blockedIds = new Set<string>();
  /** Account each native session id was first seen under; kept after end() so a resumed id can't change owner. */
  private readonly owners = new Map<string, string | null>();
  private readonly options: RuntimeOptions;
  private hinted = false;
  /** Sessions the host plugin confirmed as eligible for capture (see RuntimeOptions.eligibility). */
  private readonly eligibleIds = new Set<string>();
  private readonly subagentIds = new Set<string>();
  private pendingDone?: { account: string; at: number };
  private pendingRetry = false;
  private pendingTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  /** Unloading: no network writes, but proofs already received are still applied before saving. */
  private uploadsStopped = false;

  constructor(options: RuntimeOptions) {
    this.options = options;
    this.workspace = detectProject(options.cwd).workspace ?? options.cwd;
    this.project = detectProject(options.cwd, options.project || this.settings.project || undefined).name;
    this.api = options.api ?? new MemContextClient({ client: options.client });
    // Every runtime (including a hot-reload replacement) replays its workspace's leftovers under its own,
    // current plugin options; in-process duplicates are skipped per record.
    if (this.workspace) {
      const timer = setTimeout(() => void this.retryPendingFinals().catch(() => undefined), 3000);
      timer.unref?.();
    }
  }

  /**
   * First sighting without a "seen fresh" record: the first non-empty snapshot must hold no more user turns
   * than the prompts this process admitted (at least one). More means earlier turns (a fork's copied history, a session from before install) were never
   * checked against opt-outs or accounts, so the session is never uploaded. Empty snapshots verify nothing.
   */
  private verify(id: string, s: LiveSession, messages: TranscriptMessage[], partial = false): boolean {
    if (!s.unverified) return true;
    if (partial || s.blocked) return false; // only a complete history of a usable session proves a fresh start
    const users = cleanMessages(messages).filter((m) => m.role === "user");
    if (!users.length) return false;
    // strictTurns checks every message of a new session's first snapshot (by message id when the host gives
    // them), and writes the proof only after that passes.
    if (this.options.strictTurns) {
      s.unverified = false;
      return true;
    }
    // Every user turn but at most one must be a prompt this process watched being asked (by content, so
    // drafts the host rejected never vouch for anything); two quick turns before a debounced capture pass.
    // Each admitted prompt vouches for one turn only (a repeated "continue" can't cover copied turns).
    const left = new Set(s.prompts);
    const unmatched = users.filter((m) => !left.delete(promptKey(m.content))).length;
    if (unmatched > 1) {
      if (!markDenied(this.ns, id)) denyInProcess(this.ns, id);
      s.blocked = true;
      return false;
    }
    // Under strictTurns the "seen fresh" proof is written only after the strict check also passes.
    markSeen(this.ns, id);
    s.unverified = false;
    return true;
  }

  /**
   * Record a prompt this instance watched being asked (prompt hook, or the stored message as seen from this
   * instance's own context hook, after other plugins may have rewritten it).
   */
  admit(id: string, prompt: string | undefined, messageId?: string): void {
    // The host's id for the message this prompt creates binds the admission to that exact stored message.
    if (messageId && this.options.strictTurns && !this.disposed) {
      const st = this.strictState(id, this.session(id));
      st.admittedIds.add(messageId);
      st.usesIds = true; // from now on only id-bound admissions count for this session
      this.saveAdmits(id, st);
    }
    if (!prompt?.trim()) return;
    this.session(id).prompts.add(promptKey(prompt));
    if (this.options.strictTurns) {
      // Counted: two separate messages with the same text each need their own admission.
      const st = strictFor(this.ns, id);
      const k = promptKey(prompt);
      st.unconsumed.set(k, (st.unconsumed.get(k) ?? 0) + 1);
    }
  }

  /** strictTurns: new user turns must match prompts this instance admitted; otherwise stop uploading this session. */
  private turnsAdmitted(id: string, s: LiveSession, messages: TranscriptMessage[]): boolean {
    // Keyed by role + content: user turns need an admitted prompt, assistant replies need a model step
    // that ran through this process's context hook (a turn continued elsewhere earns neither).
    // A host message id (when known) identifies a message across content growth (a reply still streaming).
    const items = cleanMessages(messages).map((m) => ({ role: m.role, id: m.id, key: m.id ? `${m.role}#${m.id}` : `${m.role}:${promptKey(m.content)}`, prompt: promptKey(m.content) }));
    const st = this.strictState(id, s);
    const checked = st.checked ?? new Map<string, number>();
    st.checked = checked;
    // Every message must be one already checked (by content, any window: compaction can drop a prefix)
    // or consume its own proof; anything else happened somewhere this process couldn't check.
    const seen = new Map(checked);
    const added: string[] = [];
    // Proofs are only spent if the whole snapshot passes (a reply whose proof is still pending must not
    // cost the earlier messages theirs).
    const saved = { admitted: new Set(st.admittedIds), unconsumed: new Map(st.unconsumed), stepIds: st.stepIds && new Set(st.stepIds), steps: st.steps };
    for (const it of items) {
      const n = seen.get(it.key) ?? 0;
      if (n > 0) {
        seen.set(it.key, n - 1);
        continue;
      }
      let ok = false;
      // With host message ids, a user message needs the admission of that exact message (text may have
      // been rewritten by another plugin; a cancelled draft's id never appears); without ids, by content.
      if (it.role === "user") {
        // Id-bound prompts count only once their delivery was observed here (confirmDelivered checkpoints
        // them, so they are found as checked above); without host ids, by admitted content.
        ok = st.usesIds ? false : take(st.unconsumed, it.prompt);
      }
      else if (st.stepIds) ok = Boolean(it.id) && st.stepIds.delete(it.id ?? ""); // bound to the exact reply
      else if ((st.steps ?? 0) > 0) {
        st.steps = (st.steps ?? 0) - 1;
        ok = true;
      }
      if (!ok) {
        // Not uploaded while any message lacks proof. No permanent deny: proof can still arrive (a late step
        // event, a delivery confirmed by the context hook), and after a restart only the durable checkpoint
        // counts, so the unproven message stays unproven there too.
        st.admittedIds = saved.admitted;
        st.unconsumed = saved.unconsumed;
        st.stepIds = saved.stepIds;
        st.steps = saved.steps;
        s.proven = false;
        return false;
      }
      added.push(it.key);
    }
    for (const k of added) checked.set(k, (checked.get(k) ?? 0) + 1);
    s.proven = this.commitChecked(id, s, st, added.length > 0);
    return s.proven;
  }

  /** Persist the checkpoint; a new session's "seen fresh" proof is published only after it is on disk. */
  private commitChecked(id: string, s: LiveSession, st: ReturnType<typeof strictFor>, changed: boolean): boolean {
    const keys = [...(st.checked ?? new Map<string, number>())].flatMap(([k, n]) => Array<string>(n).fill(k));
    if ((changed || s.freshHere) && !saveChecked(this.ns, id, keys, this.options.cwd ?? "")) return false;
    if (s.freshHere) markSeen(this.ns, id, this.options.cwd ?? "");
    return true;
  }

  /**
   * Shared strict state, loaded once per process: a session verified here before (host restarted) starts from
   * its durable checkpoint; a session new here starts empty,
   * so its first snapshot is checked like any other. Anything added while no process here was watching
   * (plugin or capture off) still needs proof, which it can't have.
   */
  private strictState(id: string, s: LiveSession): ReturnType<typeof strictFor> {
    const st = strictFor(this.ns, id);
    if (!st.loaded) {
      st.loaded = true;
      st.checked ??= new Map();
      // Only a checkpoint written in this location counts (a moved session starts empty).
      for (const k of loadChecked(this.ns, id, this.options.cwd ?? "") ?? []) st.checked.set(k, (st.checked.get(k) ?? 0) + 1);
      // Admissions from an earlier process here (a queued prompt delivered after a restart). They never
      // vouch by themselves: only confirmDelivered, from a context hook running here with capture on, uses them.
      const saved = loadAdmitted(this.ns, id);
      st.persistedAdmits = new Set(saved && saved.where === (this.options.cwd ?? "") ? saved.ids : []);
    }
    st.checked ??= new Map();
    return st;
  }

  /**
   * strictTurns: a non-transcript history entry (e.g. a compaction) must be checkpointed or earned by this
   * process's own hook; otherwise it happened where nobody could check consent and the session is denied.
   */
  admitMarker(id: string, key: string): boolean {
    if (!this.options.strictTurns) return true;
    const s = this.session(id);
    const st = this.strictState(id, s);
    if ((st.checked?.get(key) ?? 0) > 0) return true;
    this.deny(id);
    this.blockedIds.add(id);
    return false;
  }

  /**
   * strictTurns: a model step is about to run for this session in this instance (context hook). Credits one
   * assistant reply; in a workspace where capture is off, the session is denied for good instead.
   */
  noteStep(id: string, credit = true): void {
    const policy = this.settings;
    if (!policy.enabled || !policy.capture) {
      this.deny(id);
      return;
    }
    if (this.options.strictTurns && !this.disposed) {
      const st = strictFor(this.ns, id);
      if (!credit) return; // compactions are bound by id in the compaction hook (markChecked)
      if (st.eventIds?.length) this.markChecked(id, `assistant#${st.eventIds.pop() ?? ""}`);
      else st.steps = (st.steps ?? 0) + 1;
    }
  }

  /**
   * strictTurns: record a message as checked right away (durably, in this location), e.g. the reply of a step
   * that ran here, or a prompt this instance admitted and then watched being delivered. A crash before the
   * next capture then doesn't turn the session's own turns into unproven ones.
   */
  markChecked(id: string, key: string): void {
    if (!this.options.strictTurns || this.disposed) return; // a retired runtime never writes authorization state
    const st = this.strictState(id, this.session(id));
    const checked = st.checked ?? new Map<string, number>();
    st.checked = checked;
    if (checked.has(key)) return;
    checked.set(key, 1);
    saveChecked(this.ns, id, [...checked].flatMap(([k, n]) => Array<string>(n).fill(k)), this.options.cwd ?? "");
  }

  /** strictTurns: tie a stored user message to an id-bound admission made here (consumed), and checkpoint it. */
  confirmDelivered(id: string, messageId: string): boolean {
    if (!this.options.strictTurns || this.disposed) return false;
    const policy = this.settings;
    if (!policy.enabled || !policy.capture) {
      // Delivered into a session here while capture is off: that turn joins its history for good.
      if (this.hasAdmission(id, messageId)) this.deny(id);
      return false;
    }
    const st = this.strictState(id, this.session(id));
    if (st.admittedIds.delete(messageId) || st.persistedAdmits?.delete(messageId)) {
      this.markChecked(id, `user#${messageId}`);
      this.saveAdmits(id, st);
      return true;
    }
    return false;
  }

  /**
   * strictTurns: a delivery this location has no admission for. It may be a prompt nobody here watched being
   * asked (or a synthetic/compaction/move item); until a read shows it isn't a user message, no compaction
   * may be authorized (a published checkpoint can hide it from later reads).
   */
  noteUnmatchedDelivery(id: string, messageId: string): void {
    if (!this.options.strictTurns || this.disposed) return;
    (strictFor(this.ns, id).unresolved ??= new Set()).add(messageId);
  }

  /** strictTurns: a read showed this delivered id is not a user message. */
  resolveDelivery(id: string, messageId: string): void {
    strictFor(this.ns, id).unresolved?.delete(messageId);
  }

  hasUnresolvedDelivery(id: string): boolean {
    return (strictFor(this.ns, id).unresolved?.size ?? 0) > 0;
  }

  /** Whether this location holds an admission (in-process or persisted) for that exact message id. */
  hasAdmission(id: string, messageId: string): boolean {
    if (!this.options.strictTurns) return false;
    if (strictFor(this.ns, id).admittedIds.has(messageId)) return true;
    const saved = loadAdmitted(this.ns, id);
    return Boolean(saved && saved.where === (this.options.cwd ?? "") && saved.ids.includes(messageId));
  }

  private saveAdmits(id: string, st: ReturnType<typeof strictFor>): void {
    saveAdmitted(this.ns, id, this.options.cwd ?? "", [...st.admittedIds, ...(st.persistedAdmits ?? [])]);
  }

  /** strictTurns: forget the last check result (a new authorization must come from a fresh check). */
  resetProof(id: string): void {
    const s = this.sessions.get(id);
    if (s) s.proven = false;
  }

  /** strictTurns: whether the latest snapshot passed the per-message check. */
  isProven(id: string): boolean {
    return !this.options.strictTurns || Boolean(this.sessions.get(id)?.proven);
  }

  /** strictTurns: our compaction hook ran (history proven) with no compaction row yet (background precompute). */
  notePrecompaction(id: string): void {
    if (!this.options.strictTurns || this.disposed) return; // a retired runtime never writes authorization state
    const st = strictFor(this.ns, id);
    st.precomputes = Math.min(5, (st.precomputes ?? 0) + 1);
  }

  /** strictTurns: a compaction row was started; bind it to a pending precompute credit by its exact id. */
  noteCompactionStarted(id: string, rowId: string): void {
    if (!this.options.strictTurns || !rowId || this.disposed) return; // a retired runtime never writes authorization state
    strictFor(this.ns, id).startedRow = rowId; // bound only if OpenCode publishes it (compaction ended)
  }

  /**
   * strictTurns: the started compaction was published. If our hook already bound it (a normal compaction),
   * nothing to do; otherwise it came from a background precompute, which a credit from our hook (after
   * proof) may cover. A failed start (`ok` false) drops the candidate and keeps the credit.
   */
  noteCompactionEnded(id: string, ok: boolean): void {
    if (!this.options.strictTurns || this.disposed) return; // a retired runtime never writes authorization state
    const st = strictFor(this.ns, id);
    const rowId = st.startedRow;
    st.startedRow = undefined;
    if (!ok || !rowId) return;
    const key = `compaction#${rowId}`;
    if ((st.checked?.get(key) ?? 0) > 0 || (st.precomputes ?? 0) <= 0) return;
    st.precomputes = (st.precomputes ?? 0) - 1;
    this.markChecked(id, key);
  }

  /** strictTurns: whether a precompute credit from this process's own hook is waiting to be bound. */
  hasPrecompute(id: string): boolean {
    return this.options.strictTurns === true && (strictFor(this.ns, id).precomputes ?? 0) > 0;
  }

  /** Track a host read so unload drains it (≤500 ms) before saving; returns the same promise. */
  trackLoad<T>(id: string, read: Promise<T>): Promise<T> {
    const s = this.session(id);
    const done = read.then(
      () => undefined,
      () => undefined,
    );
    s.loading = done;
    void done.finally(() => {
      if (s.loading === done) s.loading = undefined;
    });
    return read;
  }

  /** strictTurns: whether a key (e.g. `user#<id>`) is in this location's checkpoint. */
  isChecked(id: string, key: string): boolean {
    if (!this.options.strictTurns) return true;
    return (this.strictState(id, this.session(id)).checked?.get(key) ?? 0) > 0;
  }

  /** strictTurns: drop pending precompute credits (the history they would summarize failed the check). */
  clearPrecompute(id: string): void {
    const st = strictFor(this.ns, id);
    st.precomputes = 0;
    st.startedRow = undefined;
  }

  /** strictTurns: run the per-message check on a snapshot locally (no upload). */
  checkLocal(id: string, messages: TranscriptMessage[]): boolean {
    if (!this.options.strictTurns) return true;
    const s = this.session(id);
    const policy = this.settings;
    if (!policy.enabled || !policy.capture || s.blocked || isDenied(this.ns, id) || deniedInProcess(this.ns, id)) return false;
    return this.verify(id, s, messages) && this.turnsAdmitted(id, s, messages);
  }

  /** Unload starts: no network writes from now on; already-received proofs still apply until dispose(). */
  beginUnload(): void {
    this.uploadsStopped = true;
  }

  /**
   * Unload: keep eligible unsent work on disk (no network now); the next runtime replays it under its own
   * policy. A debounced read still pending (the turn that just finished) is run first, briefly.
   */
  async persistAll(): Promise<void> {
    this.uploadsStopped = true; // no network writes from here on; the drain below is local only
    for (const [id, s] of this.sessions) {
      if (s.timer && s.load) {
        clearTimeout(s.timer);
        s.timer = undefined;
        const fresh = await race(Promise.resolve().then(s.load), 500, undefined);
        if (fresh) this.remember(id, fresh);
      } else if (s.loading) await race(s.loading, 500, undefined);
      this.persistFinal(id, s);
    }
  }

  /**
   * strictTurns: the host announced a step with the id of the reply it will write. Paired with this
   * instance's own context hook (whichever comes second binds them), the credit then covers that exact reply.
   */
  noteStepEvent(id: string, replyId: string): void {
    if (!this.options.strictTurns || !replyId || this.disposed) return; // a retired runtime never writes authorization state
    const st = strictFor(this.ns, id);
    st.stepIds ??= new Set();
    if ((st.steps ?? 0) > 0) {
      st.steps = (st.steps ?? 0) - 1;
      this.markChecked(id, `assistant#${replyId}`);
    } else {
      st.eventIds = [...(st.eventIds ?? []), replyId].slice(-20);
    }
  }

  /** Durable copy of a session's final upload, written before waiting on the network (the host may exit). */
  private persistFinal(id: string, s: LiveSession): { generation: string; sig: string } | undefined {
    const policy = this.settings;
    if (!s.account || s.blocked || !policy.enabled || !policy.capture || isDenied(this.ns, id) || deniedInProcess(this.ns, id)) return;
    if (!this.verify(id, s, s.last)) return;
    if (this.options.strictTurns && !this.turnsAdmitted(id, s, s.last)) return;
    const messages = mergeBase(s.base, cleanMessages(s.last)); // never drop an earlier unsent final
    if (isAutomatedTranscript(messages)) return;
    // Without a known workspace its opt-out couldn't be re-checked later, so nothing is saved.
    const workspace = this.workspace;
    const sig = createHash("sha256").update(JSON.stringify(messages.map((m) => [m.role, m.content]))).digest("hex");
    if (!workspace || !messages.length || (s.finalOk && s.finalSig === sig)) return;
    const extra = this.options.settings ?? {};
    const generation = randomBytes(8).toString("hex");
    savePendingFinal({
      generation,
      client: this.ns,
      sessionId: id,
      account: s.account,
      project: this.project,
      workspace,
      location: this.options.cwd,
      plugin: { enabled: extra.enabled, capture: extra.capture },
      ...(!this.options.eligibility || this.eligibleIds.has(id) ? { eligible: true } : {}),
      ...(this.subagentIds.has(id) ? { subagent: true } : {}),
      acked: s.acked,
      messages,
      savedAt: Date.now(),
    });
    return { generation, sig };
  }

  /** Finish final uploads a previous process saved but could not send. Same owner, opt-out and policy rules. */
  async retryPendingFinals(): Promise<void> {
    const account = this.api.fingerprint();
    // Signed out: try again once an account is available (see ingest/recall), not just once per process.
    if (!account || this.pendingRetry || this.disposed || this.uploadsStopped) return;
    this.pendingDone = { account, at: Date.now() };
    this.pendingRetry = true;
    try {
      await this.replayPending(account);
    } finally {
      this.pendingRetry = false;
    }
  }

  /** One background retry in 30 minutes for a replay the server only partly accepted (unref'd). */
  private retryLater(): void {
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      this.pendingDone = undefined;
      this.retryPendingIfDue();
    }, 30 * 60_000);
    this.pendingTimer.unref?.();
  }

  /** Called whenever an account is available: replays leftovers that couldn't be replayed while signed out. */
  private retryPendingIfDue(): void {
    const account = this.api.fingerprint();
    if (!account || !this.workspace) return;
    // Per account (a record waits for its own account), and again every 30 minutes for incomplete sends.
    if (this.pendingDone && this.pendingDone.account === account && Date.now() - this.pendingDone.at < 30 * 60_000) return;
    void this.retryPendingFinals().catch(() => undefined);
  }

  private async replayPending(account: string): Promise<void> {
    for (const p of listPendingFinals(this.ns)) {
      // Expired, opted out, or another app's generator session (also catches finals saved by older versions).
      if (Date.now() - p.savedAt > 7 * 86_400_000 || isDenied(p.client, p.sessionId) || isAutomatedTranscript(p.messages)) {
        dropPendingFinal(p.client, p.sessionId, p.generation);
        continue;
      }
      // Replayed only by a runtime for the same host location (plugin options are per location).
      if (p.workspace !== this.workspace || (p.location ?? p.workspace) !== (this.options.cwd ?? this.workspace)) continue;
      if (this.sessions.has(p.sessionId) || !account || p.account !== account || claimOwner(p.client, p.sessionId, null) !== account) continue;
      // The originating workspace policy plus the plugin's own switches, re-read before every request.
      const allowedNow = () => {
        const base = loadSettings(p.workspace);
        // Saved and current plugin switches both apply (e.g. OpenClaw restarted with autoCapture: false).
        const now = this.options.settings ?? {};
        return base.enabled && base.capture && p.plugin?.enabled !== false && p.plugin?.capture !== false && now.enabled !== false && now.capture !== false;
      };
      if (!allowedNow()) {
        dropPendingFinal(p.client, p.sessionId, p.generation);
        continue;
      }
      // A sub-agent final saved while sub-agents were allowed replays only while they still are.
      if (p.subagent && !this.options.subagents) {
        dropPendingFinal(p.client, p.sessionId, p.generation);
        continue;
      }
      if (this.options.eligibility) {
        const now = await this.options.eligibility(p.sessionId).catch(() => undefined);
        if (now === false) {
          dropPendingFinal(p.client, p.sessionId, p.generation);
          continue;
        }
        // Unknown now (e.g. a deleted session) and never confirmed when saved: never sent; it expires.
        if (now === undefined && !p.eligible) continue;
      }
      const slot = `${p.client}\u0000${p.sessionId}`;
      if (replaying.has(slot)) {
        this.retryLater(); // another (e.g. retiring) runtime is sending it: look again later
        continue;
      }
      replaying.add(slot);
      try {
        const progress = await ingestSegments(this.api, {
          sessionId: p.sessionId,
          messages: p.messages,
          project: p.project,
          final: true,
          acked: p.acked,
          account,
          allowed: () => !this.disposed && !this.uploadsStopped && allowedNow() && !isDenied(p.client, p.sessionId) && !deniedInProcess(p.client, p.sessionId) && !this.sessions.has(p.sessionId) && pendingGeneration(p.client, p.sessionId) === p.generation,
        });
        // Only the record this replay read is updated or removed; a newer save wins.
        if (progress.complete) dropPendingFinal(p.client, p.sessionId, p.generation);
        else {
          updatePendingFinal({ ...p, acked: progress.acked });
          this.retryLater();
        }
      } catch (error) {
        this.log(`pending final failed: ${(error as Error).message}`);
        if (!(error instanceof AccountChangedError)) this.retryLater(); // transient: try again later
      } finally {
        replaying.delete(slot);
      }
    }
  }

  /**
   * Current policy, re-read on every use (config files only) so a newly saved opt-out applies at once.
   * From the checkout being worked in (worktree top), even when the agent starts in a subdirectory.
   */
  get settings(): Settings {
    this.workspace ??= detectProject(this.options.cwd).workspace ?? this.options.cwd;
    const base = loadSettings(this.workspace);
    const extra = this.options.settings ?? {};
    const value: Settings = { ...base, ...extra };
    // Plugin options (e.g. OpenClaw autoCapture) may switch features off, never back on over a user/env "off".
    for (const key of ["enabled", "injectOnStart", "recallOnPrompt", "capture"] as const) {
      value[key] = base[key] && (extra[key] ?? true);
    }
    return value;
  }

  get client(): string {
    return this.options.client;
  }

  /** Namespace for owner, consent and pending records (stable even if the API client label changes). */
  private get ns(): string {
    return this.options.storeAs ?? this.options.client;
  }

  private log(message: string): void {
    try {
      this.options.log?.(`[memcontext] ${message}`);
    } catch {
      // Logging must never break the agent.
    }
  }

  private session(id: string): LiveSession {
    const account = this.api.fingerprint();
    let s = this.sessions.get(id);
    if (s && s.account && account && s.account !== account) {
      // Signed-in account changed: drop cached memory and never upload this conversation.
      s.shown.clear();
      s.recent.clear();
      s.start = undefined;
      s.startDelivered = false;
      s.blocked = true;
      // Turns under another account join this history: never upload it, even after switching back.
      this.deny(id);
    }
    if (s?.blocked) this.blockedIds.add(id);
    // No owner yet (was signed out): claim now that an account may be available.
    if (s && !s.account && !s.blocked && account) {
      // Same migration rule on every attempt: an older saved binding always wins over the current account.
      const owner = claimOwner(this.ns, id, loadSession(this.ns, id).account ?? account);
      if (owner) {
        this.owners.set(id, owner);
        s.account = owner;
        if (owner !== account) this.deny(id);
      } else {
        s.blocked = true; // signed in but the claim failed: no later account may take it
        this.blockedIds.add(id);
        dropSeen(this.ns, id); // and after a restart it can't count as verified either
      }
    }
    if (!s) {
      // The first owner is persisted on disk, so a restarted host can't move an old transcript to a new account.
      // Atomic durable claim; without a confirmed owner nothing is uploaded (fail closed).
      // Verified = this process saw it, or a "seen fresh" record exists. An owner record alone is not
      // proof: it is written at first sight, before the history is checked.
      // Strict hosts trust the proof only in the location it was recorded in (a moved session must not
      // inherit a baseline: compaction can hide the move from the visible history).
      const where = seenWhere(this.ns, id);
      const known = this.owners.has(id) || (where !== null && (!this.options.strictTurns || where === (this.options.cwd ?? "")));
      const owner = this.owners.has(id) ? (this.owners.get(id) ?? null) : claimOwner(this.ns, id, loadSession(this.ns, id).account ?? account);
      if (owner) this.owners.set(id, owner);
      // Signed in but the claim couldn't be written: never let a later account take this conversation.
      const claimFailed = !owner && Boolean(account);
      if (claimFailed) dropSeen(this.ns, id);
      s = {
        unverified: !known,
        freshHere: !known,
        prompts: new Set(),
        account: owner,
        blocked: this.blockedIds.has(id) || claimFailed || Boolean(owner && account && owner !== account),
        shown: new Set(),
        recent: new Map(),
        startDelivered: false,
        sentCount: 0,
        acked: 0,
        last: [],
        queue: Promise.resolve(),
      };
      this.sessions.set(id, s);
      // An unsent final from an earlier process for this session (same location and owner): its messages
      // stay part of every upload until a final including them is acknowledged (a resumed, compacted view
      // must not replace them).
      const prior = listPendingFinals(this.ns).find((p) => p.sessionId === id && p.workspace === this.workspace && (p.location ?? p.workspace) === (this.options.cwd ?? this.workspace) && p.account === owner);
      // Same rules as replay: never restore a generator final, or a sub-agent final once sub-agents are off.
      if (prior && (isAutomatedTranscript(prior.messages) || (prior.subagent && !this.options.subagents))) dropPendingFinal(this.ns, id, prior.generation);
      else if (prior) {
        s.base = prior.messages;
        s.baseGeneration = prior.generation;
      }
      if (owner && account && owner !== account) this.deny(id); // a mixed-account history is never uploaded
    }
    return s;
  }

  /** One-time "not connected" hint when nobody is signed in. */
  private hintIfSignedOut(): string {
    if (this.api.fingerprint() || this.hinted) return "";
    this.hinted = true;
    return NOT_CONNECTED_HINT;
  }

  guide(): string {
    const base = sessionGuide(this.project);
    const raw = this.options.guideSuffix;
    const suffix = typeof raw === "function" ? raw() : raw;
    if (!suffix) return base;
    return base.replace("</memcontext-guide>", `${suffix}\n</memcontext-guide>`);
  }

  /** Memory may be shown for this session only to the account that owns it, while signed in. */
  activeFor(id: string): boolean {
    const s = this.session(id);
    const current = this.api.fingerprint();
    return !s.blocked && Boolean(current) && current === s.account;
  }

  /**
   * Final gate right before memory is handed to the model: joins the parts, but after a logout or
   * switch only the "not connected" hint survives (never a previous account's memory).
   */
  deliver(id: string, ...parts: string[]): string {
    const keep = this.activeFor(id) ? parts : parts.filter((p) => p === NOT_CONNECTED_HINT);
    return keep.filter(Boolean).join("\n\n");
  }

  /** True when a prompt is long enough and not a slash/shell/memory shortcut. */
  wantsRecall(prompt: string | undefined): prompt is string {
    if (!prompt) return false;
    const p = prompt.trim();
    return p.length >= this.settings.minPromptChars && !/^[/!#]/.test(p) && !isFillerPrompt(p);
  }

  /** Session-start block (memory + guide), fetched once per session and cached. Empty when unavailable. */
  sessionStart(id: string): Promise<string> {
    if (!this.settings.enabled || !this.settings.injectOnStart) return Promise.resolve("");
    if (this.sessions.get(id)?.automated) return Promise.resolve("");
    // Signed out or switched account: never serve the cached block of the previous one.
    if (!this.activeFor(id)) return Promise.resolve(this.hintIfSignedOut());
    const s = this.session(id);
    if (!s.start) {
      s.start = this.fetchStart(s).then((text) => {
        // Retry on the next turn after a transient failure.
        if (!text) s.start = undefined;
        return text;
      });
    }
    // Recheck after the await: a logout/switch while the request was in flight discards the response.
    return s.start.then((text) => (this.activeFor(id) ? text : ""));
  }

  /** The session-start block only the first time it is asked for (prepend-style harnesses). */
  async sessionStartOnce(id: string): Promise<string> {
    const s = this.session(id);
    if (s.startDelivered || !this.activeFor(id)) return s.startDelivered ? "" : this.hintIfSignedOut();
    const text = await race(this.sessionStart(id), this.options.startTimeoutMs ?? 8000, "");
    if (text) s.startDelivered = true;
    return text;
  }

  private async fetchStart(s: LiveSession): Promise<string> {
    try {
      const ctx = await this.api.context({ project: this.project, maxTokens: this.settings.startTokens, timeoutMs: this.options.startTimeoutMs ?? 8000, expectAccount: s.account });
      for (const id of memoryIds(ctx)) s.shown.add(id);
      return `${sanitizeBlock(ctx.text)}\n\n${this.guide()}`;
    } catch (error) {
      if (error instanceof NotAuthenticatedError) {
        if (this.hinted) return "";
        this.hinted = true;
        this.log("not connected: run npx memcontext-plugin login");
        return NOT_CONNECTED_HINT;
      }
      this.log(`session start failed: ${(error as Error).message}`);
      return "";
    }
  }

  /** Prompt-relevant memories not yet shown in this session. Empty on skip, timeout or error. */
  async recall(id: string, prompt: string | undefined, messageId?: string): Promise<string> {
    this.notePrompt(id, prompt, messageId);
    return this.fetchRecall(id, prompt);
  }

  /**
   * Synchronous part of a prompt: admission (binding the session to the account signed in right now) and the
   * opt-out check under the current policy. Call it at hook entry, before any await.
   */
  notePrompt(id: string, prompt: string | undefined, messageId?: string): void {
    // Another app's one-shot generator (e.g. a T3 Code title), recognized by its first prompt: no memory is shown
    // for that turn. Any later prompt means a person is talking. Uploads are decided from the whole transcript
    // (isAutomatedTranscript), so nothing here is permanent.
    const s = this.session(id);
    s.automated = !s.prompts.size && !s.last.length && !s.sentCount && isHelperPrompt(prompt) ? true : undefined;
    this.retryPendingIfDue();
    // Prompt admission: distinct prompts this process watched being asked (host retries of one prompt count once).
    this.admit(id, prompt, messageId);
    // Turns in an opted-out workspace join this session's history: record the denial for every runtime;
    // if it can't be persisted, block the session in this process (fail closed).
    if ((!this.settings.enabled || !this.settings.capture) && !markDenied(this.ns, id)) {
      this.session(id).blocked = true;
      this.blockedIds.add(id);
      denyInProcess(this.ns, id);
    }
  }

  /** Recall for a prompt already noted with notePrompt(); only for the session's own account. */
  async fetchRecall(id: string, prompt: string | undefined): Promise<string> {
    if (!this.settings.enabled || !this.settings.recallOnPrompt || !this.wantsRecall(prompt)) return "";
    if (this.sessions.get(id)?.automated) return "";
    if (!this.activeFor(id)) return "";
    const s = this.session(id);
    const now = Date.now();
    for (const [k, t] of s.recent) if (now - t > RECENT_TTL_MS) s.recent.delete(k);
    const key = createHash("sha1").update(prompt.trim().toLowerCase()).digest("hex").slice(0, 16);
    if (s.recent.has(key)) return "";
    try {
      const ctx = await race(
        this.api.context({ query: stripInjected(prompt), project: this.project, maxTokens: this.settings.promptTokens, exclude: [...s.shown], timeoutMs: this.settings.recallTimeoutMs, expectAccount: s.account }),
        this.settings.recallTimeoutMs + 500,
        null,
      );
      if (!ctx || !this.activeFor(id)) return "";
      // First turn: recall and session start run in parallel; let start record its ids so nothing shows twice.
      if (s.start) await race(s.start, 1500, "");
      if (!this.activeFor(id)) return ""; // signed out or switched while waiting
      s.recent.set(key, now);
      const { text, ids } = renderRecall(ctx, s.shown, { maxTokens: this.settings.promptTokens, project: this.project });
      for (const i of ids) s.shown.add(i);
      return text;
    } catch {
      return "";
    }
  }

  /** Make a session ineligible for upload for good (e.g. a turn from someone other than the owner). */
  deny(id: string): void {
    if (!markDenied(this.ns, id)) denyInProcess(this.ns, id);
    const s = this.sessions.get(id);
    if (s) s.blocked = true;
  }

  /** After 10 quiet minutes, send the latest snapshot as final (idempotent; a later turn uploads again). */
  private scheduleIdleFinal(id: string, s: LiveSession): void {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(() => {
      s.idleTimer = undefined;
      if (this.sessions.get(id) !== s || s.blocked) return;
      // New work pending (a debounced capture or a host read): not idle after all; that capture reschedules.
      if (s.timer || s.loading) return;
      s.queue = s.queue.then(() => this.ingest(id, s, s.last, true)).catch((error: Error) => this.log(`idle final failed: ${error.message}`));
    }, 10 * 60_000);
    s.idleTimer.unref?.();
  }

  /** Record the newest transcript synchronously, so an end() racing an async load still sends it. */
  remember(id: string, messages: TranscriptMessage[]): void {
    const s = this.session(id);
    if (messages.length >= s.last.length) s.last = messages;
  }

  /** The host plugin confirmed this session may be captured (recorded in its saved finals, with its kind). */
  markEligible(id: string, subagent = false): void {
    this.eligibleIds.add(id);
    if (subagent) this.subagentIds.add(id);
  }

  /**
   * Hook entry, before any await: a step or compaction that starts while capture is off joins this session's
   * history for good, so the opt-out is recorded now (a setting change during a later await can't undo it).
   */
  notePolicy(id: string): void {
    const policy = this.settings;
    if (!policy.enabled || !policy.capture) this.deny(id);
  }

  /** Ingest the session's full transcript. Serialized per session; resolves when done. */
  capture(id: string, messages: TranscriptMessage[], final = false, partial = false): Promise<void> {
    const s = this.session(id);
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = undefined;
    }
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = undefined;
    }
    s.queue = s.queue.then(() => this.ingest(id, s, messages, final, partial)).catch((error: Error) => this.log(`capture failed: ${error.message}`));
    return s.queue;
  }

  /** Debounced capture for "turn finished" signals that may fire in bursts. */
  scheduleCapture(id: string, load: () => Promise<TranscriptMessage[]> | TranscriptMessage[], delayMs = 1500): void {
    const s = this.session(id);
    if (s.timer) clearTimeout(s.timer);
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = undefined;
    }
    s.load = load;
    s.timer = setTimeout(() => {
      s.timer = undefined;
      // Tracked so an end() racing this host read waits for it instead of finishing with an older snapshot.
      const loading = Promise.resolve()
        .then(load)
        .then((messages) => {
          this.remember(id, messages);
          // Queue without touching timers: a newer debounced capture scheduled meanwhile must survive.
          s.queue = s.queue.then(() => this.ingest(id, s, messages, false)).catch((error: Error) => this.log(`capture failed: ${error.message}`));
          return s.queue;
        })
        .catch((error: Error) => this.log(`capture load failed: ${error.message}`))
        .finally(() => {
          if (s.loading === loading) s.loading = undefined;
        });
      s.loading = loading;
    }, delayMs);
    s.timer.unref?.();
  }

  private async ingest(id: string, s: LiveSession, messages: TranscriptMessage[], final: boolean, partial = false): Promise<void> {
    // A session that ever ran under an opted-out workspace (any runtime) never uploads its history.
    if (!this.settings.enabled || !this.settings.capture) {
      if (!markDenied(this.ns, id)) {
        s.blocked = true;
        denyInProcess(this.ns, id);
      }
      return;
    }
    if (s.blocked || isDenied(this.ns, id) || deniedInProcess(this.ns, id)) return;
    // First sighting without an owner record: earlier turns (a fork's copied history, a session from before
    // install) were never checked against opt-outs or accounts, so such a session is never uploaded.
    if (!this.verify(id, s, messages, partial)) return;
    if (this.options.strictTurns && !this.turnsAdmitted(id, s, messages)) return;
    // Upload only as the confirmed owner, while that account is signed in.
    if (!s.account || this.api.fingerprint() !== s.account) return;
    this.retryPendingIfDue();
    // s.last keeps the active view alone; the restored prefix is merged only for uploads and saves.
    const active = cleanMessages(messages);
    if (active.length >= s.last.length) s.last = active;
    const clean = mergeBase(s.base, active);
    if (!clean.length) return;
    // A generator session (decided from everything that would be sent, including a restored earlier final).
    if (isAutomatedTranscript(clean)) return;
    const sig = createHash("sha256").update(JSON.stringify(clean.map((m) => [m.role, m.content]))).digest("hex");
    if (!final && (clean.length < s.sentCount || sig === s.sentSig)) {
      // Nothing new, but an accepted snapshot not yet final still needs the idle finalizer.
      if (s.sentSig && s.finalSig !== s.sentSig) this.scheduleIdleFinal(id, s);
      return;
    }
    if (final && s.finalSig === sig && s.finalOk) return;
    const current = this.api.fingerprint();
    if (current && s.account && current !== s.account) {
      s.blocked = true; // switched account: never upload this conversation
      return;
    }
    // A newer final attempt invalidates the previous success until it is itself accepted.
    if (final) s.finalOk = false;
    try {
      const progress = await ingestSegments(this.api, {
        sessionId: id,
        messages: clean,
        project: this.project,
        final,
        acked: s.acked,
        account: s.account,
        // Consent re-checked right before every request.
        allowed: () => {
          const policy = this.settings;
          return !this.disposed && !this.uploadsStopped && policy.enabled && policy.capture && !s.blocked && !isDenied(this.ns, id) && !deniedInProcess(this.ns, id);
        },
      });
      s.acked = progress.acked;
      if (final) s.finalOk = progress.complete;
      if (!progress.complete) return; // deferred by the server: retried on the next capture
      s.sentCount = clean.length;
      s.sentSig = sig;
      if (final) {
        s.finalCount = clean.length;
        s.finalSig = sig;
        if (s.baseGeneration) {
          dropPendingFinal(this.ns, id, s.baseGeneration); // its messages were part of this acknowledged final
          s.baseGeneration = undefined;
        }
      } else this.scheduleIdleFinal(id, s);
    } catch (error) {
      if (error instanceof NotAuthenticatedError) return;
      if (error instanceof AccountChangedError) {
        s.blocked = true;
        this.blockedIds.add(id);
        return;
      }
      throw error;
    }
  }

  /** Memory block to fold into a compaction prompt so the summary keeps what matters. */
  async compactionContext(id: string): Promise<string> {
    if (!this.settings.enabled || !this.activeFor(id)) return "";
    try {
      const ctx = await race(this.api.context({ project: this.project, maxTokens: this.settings.promptTokens, timeoutMs: 4000, expectAccount: this.session(id).account }), 4500, null);
      if (!ctx?.text || !this.activeFor(id)) return "";
      this.session(id);
      return `${sanitizeBlock(ctx.text)}\nKeep any of this memory that the continuing work depends on, and state clearly what is in progress and the next step.`;
    } catch {
      return "";
    }
  }

  /** After compaction: memory shown earlier may be gone from context, and the summary becomes the handoff. */
  async compacted(id: string, summary?: string): Promise<void> {
    const s = this.session(id);
    s.shown.clear();
    s.recent.clear();
    s.startDelivered = false;
    const text = summary ? stripInjected(summary).trim() : "";
    // A session whose history was never verified (no fresh first capture yet) gets no handoff either.
    if (!text || text.length < 80 || this.disposed || this.uploadsStopped || !this.settings.enabled || !this.settings.capture || s.blocked || s.unverified || isDenied(this.ns, id) || deniedInProcess(this.ns, id)) return;
    // Strict hosts: the summary may only cover history that passed the per-message check.
    if (this.options.strictTurns && !s.proven) return;
    try {
      // Same shape as the command hooks: an explicit "In progress:" line wins over the whole summary.
      const line = text.split("\n").find((l) => /^\W*in[\s-]?progress\s*:/i.test(l));
      const content = line ? line.replace(/^\W*/, "").slice(0, 3500) : `In progress (auto-saved at compaction): ${text.slice(0, 3000)}`;
      await this.api.setHandoff({ content, project: this.project, expectAccount: s.account });
    } catch (error) {
      if (!(error instanceof NotAuthenticatedError)) this.log(`handoff failed: ${(error as Error).message}`);
    }
  }

  /** Final ingest for a session (end, delete, dispose). Uses the last transcript seen when none is given. */
  async end(id: string, messages?: TranscriptMessage[]): Promise<void> {
    const s = this.sessions.get(id);
    if (!s && !messages) return;
    let transcript = messages;
    let saved: { generation: string; sig: string } | undefined;
    // A debounced capture still pending (one-shot runs exit within the delay) must not be lost.
    if (!transcript && s?.timer && s.load) transcript = await race(Promise.resolve().then(s.load), 1500, undefined);
    else if (!transcript && s?.loading) await race(s.loading, 1500, undefined);
    if (s) {
      if (transcript && transcript.length >= s.last.length) s.last = transcript;
      saved = this.persistFinal(id, s);
    }
    if (transcript || !s) await this.capture(id, transcript ?? [], true);
    else {
      // Use the newest snapshot at the time the final upload runs (after captures already queued).
      s.queue = s.queue.then(() => this.ingest(id, s, s.last, true)).catch((error: Error) => this.log(`capture failed: ${error.message}`));
      await s.queue;
    }
    // Keep the session when the final upload did not go through, so a later end/dispose retries it.
    const after = this.sessions.get(id);
    if (after?.blocked) this.blockedIds.add(id);
    // Each end() drops only the record it saved itself (kept local across the await).
    // Only once that exact snapshot was acknowledged as final (or the session can never upload).
    if (saved && (!after || after.blocked || isDenied(this.ns, id) || (after.finalOk && after.finalSig === saved.sig))) dropPendingFinal(this.ns, id, saved.generation);
    if (!after || after.finalOk || after.blocked || !this.settings.capture) this.sessions.delete(id);
  }

  /** Finalize every open session, bounded by `budgetMs`. */
  async endAll(budgetMs = 2500): Promise<void> {
    const ids = [...this.sessions.keys()];
    await race(Promise.all(ids.map((id) => this.end(id))).then(() => undefined), budgetMs, undefined);
  }

  /** Stop all background work (plugin unload/reload): no timer or queued replay may act on old options. */
  dispose(): void {
    this.disposed = true;
    // Precompute credits come from hooks this instance ran; a summary published after it's gone (with
    // turns finished while no plugin watched) must not use them.
    if (this.options.strictTurns) for (const id of this.sessions.keys()) this.clearPrecompute(id);
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    for (const s of this.sessions.values()) {
      if (s.timer) clearTimeout(s.timer);
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.timer = s.idleTimer = undefined;
    }
  }

  /** Forget in-memory state for a session without ingesting. */
  forget(id: string): void {
    const s = this.sessions.get(id);
    if (s?.timer) clearTimeout(s.timer);
    if (s?.idleTimer) clearTimeout(s.idleTimer);
    this.sessions.delete(id);
  }
}
