import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { paths } from "./config.js";
import { readJson, tryLock, writeJson } from "./fs.js";
import type { TranscriptMessage } from "./api.js";

export interface SessionState {
  harness: string;
  sessionId: string;
  project?: string;
  cwd?: string;
  transcriptPath?: string;
  /** Account the session was captured under; stale flushes never replay into another account. */
  account?: string;
  /** Memory ids already shown to the model in this session. */
  shown: string[];
  /** Message count at the last complete ingest. */
  sentCount: number;
  /** Ingest segments fully acknowledged (never re-sent). */
  ackedSegments?: number;
  /** Session-start block waiting for the first post-tool hook (Grok, Augment). Changed only via setPending/takePending. */
  pendingStart?: string;
  /** Prompt recall waiting for the next post-tool hook in the same turn (Cursor, Grok, Augment). */
  pendingRecall?: string;
  finalized?: boolean;
  createdAt: number;
  lastSeen: number;
  /** Recent recall queries -> epoch ms, to avoid hitting the API twice for the same prompt. */
  recent?: Record<string, number>;
  /** When `shown` was last reset (compaction, /clear); older shown ids are not merged back. */
  shownResetAt?: number;
  /** When the last turn ended; recall computed before this moment is stale and dropped. */
  turnEndedAt?: number;
  /** Set when the signed-in account changed mid-session: nothing from it is ever uploaded. */
  blocked?: boolean;
  /** Which source the last capture used; a change resets segment progress. */
  source?: "file" | "log";
  /** A turn ran where capture was off or the workspace unknown: the history may hold turns that must never be uploaded. */
  denied?: boolean;
  /** The session was seen from its first event (session-start); only such sessions may be claimed and captured. */
  observedFromStart?: boolean;
  /** Random per state incarnation: a hook holding an older incarnation (revoked, then recreated) can't write over the new one. */
  generation?: string;
  /** A Codex sub-agent or internal thread: no memory is delivered and nothing is uploaded. */
  automated?: boolean;
  /** The current turn is another app's generator prompt (first prompt only): nothing is delivered for it. */
  helper?: boolean;
  /** When `helper` was last decided (by a prompt); a save carrying an older decision can't overwrite it. */
  helperAt?: number;
  /** A user prompt was already seen (generator templates only count as the first prompt). */
  prompted?: boolean;
  /** Codex: the rollout header confirmed a user thread (checked until known). */
  origin?: "user";
}

const safe = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);
const stateFile = (harness: string, sessionId: string) => join(paths.sessions(), `${harness}-${safe(sessionId)}.json`);
const logFile = (harness: string, sessionId: string) => join(paths.sessions(), `${harness}-${safe(sessionId)}.log.jsonl`);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` holding the session's lock (concurrent hooks for one session: Stop vs next prompt,
 * parallel tools). If the lock cannot be taken in time the mutation is skipped (`fallback`).
 */
function withLock<T>(harness: string, sessionId: string, fn: () => T, fallback: T, waitMs = 1500): T {
  return lockedOn(`${stateFile(harness, sessionId)}.lock`, fn, fallback, waitMs);
}

function lockedOn<T>(lockFile: string, fn: () => T, fallback: T, waitMs = 1500): T {
  let release: (() => void) | null = null;
  for (let waited = 0; waited < waitMs && !release; waited += 20) {
    release = tryLock(lockFile, 10_000);
    if (!release) sleepSync(20);
  }
  if (!release) return fallback;
  try {
    return fn();
  } finally {
    release();
  }
}

/** States read from disk: if their file disappears (a failed opt-out deleted it), they are never written back. */
const fromDisk = new WeakSet<SessionState>();

export function loadSession(harness: string, sessionId: string): SessionState {
  const existing = readJson<SessionState>(stateFile(harness, sessionId));
  if (existing && existing.sessionId === sessionId) {
    fromDisk.add(existing);
    return existing;
  }
  const now = Date.now();
  return { harness, sessionId, shown: [], sentCount: 0, createdAt: now, lastSeen: now, generation: randomBytes(8).toString("hex") };
}

/** Merge-save: never loses another hook's shown ids, cache entries, progress or pending context. */
/** Returns true only when the state was written (and this object is now bound to that incarnation). */
export function saveSession(state: SessionState): boolean {
  return withLock(state.harness, state.sessionId, () => {
    const latest = readJson<SessionState>(stateFile(state.harness, state.sessionId));
    if (!latest && fromDisk.has(state)) return false; // invalidated meanwhile: don't resurrect it
    if (latest && fromDisk.has(state) && latest.generation !== state.generation) return false; // replaced meanwhile
    // First write of this incarnation (fresh, whether or not another hook already wrote a file): its claim
    // must still stand. A revocation drops the owner record under this lock, so a stale hook can't restore it.
    if (!fromDisk.has(state) && state.account && readOwner(state.harness, state.sessionId) !== state.account) return false;
    const merged: SessionState = { ...state, lastSeen: Date.now() };
    if (latest && latest.sessionId === state.sessionId) {
      const mine = state.shownResetAt ?? 0;
      const theirs = latest.shownResetAt ?? 0;
      merged.shown = mine > theirs ? state.shown : theirs > mine ? latest.shown ?? [] : [...new Set([...(latest.shown ?? []), ...state.shown])];
      merged.shownResetAt = Math.max(mine, theirs) || undefined;
      merged.turnEndedAt = Math.max(latest.turnEndedAt ?? 0, state.turnEndedAt ?? 0) || undefined;
      merged.recent = { ...(latest.recent ?? {}), ...(state.recent ?? {}) };
      merged.sentCount = Math.max(latest.sentCount ?? 0, state.sentCount);
      // A source switch resets progress; otherwise keep the furthest acknowledged point.
      merged.ackedSegments = state.source && latest.source && state.source !== latest.source ? (state.ackedSegments ?? 0) : Math.max(latest.ackedSegments ?? 0, state.ackedSegments ?? 0);
      if (state.source && latest.source && state.source !== latest.source) merged.sentCount = state.sentCount;
      merged.pendingStart = latest.pendingStart;
      merged.pendingRecall = latest.pendingRecall;
      merged.account = latest.account ?? state.account;
      merged.generation = latest.generation ?? state.generation;
      merged.blocked = Boolean(latest.blocked || state.blocked) || undefined;
      merged.denied = Boolean(latest.denied || state.denied) || undefined;
      merged.observedFromStart = Boolean(latest.observedFromStart || state.observedFromStart) || undefined;
      merged.automated = Boolean(latest.automated || state.automated) || undefined;
      // Decided only by prompts: the newer decision wins, so a stale hook's save can't set or clear it.
      if ((state.helperAt ?? 0) > (latest.helperAt ?? 0)) {
        merged.helper = state.helper;
        merged.helperAt = state.helperAt;
      } else {
        merged.helper = latest.helper;
        merged.helperAt = latest.helperAt;
      }
      merged.prompted = Boolean(latest.prompted || state.prompted) || undefined;
      merged.origin = latest.origin ?? state.origin;
    } else {
      merged.pendingStart = undefined;
      merged.pendingRecall = undefined;
    }
    if (merged.shown.length > 400) merged.shown = merged.shown.slice(-400);
    if (merged.recent) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, t] of Object.entries(merged.recent)) if (t < cutoff) delete merged.recent[k];
    }
    try {
      writeJson(stateFile(state.harness, state.sessionId), merged);
    } catch {
      return false;
    }
    // This object now stands for the on-disk incarnation: later saves are refused if it is revoked/replaced.
    state.generation = merged.generation;
    fromDisk.add(state);
    return true;
  }, false);
}

type PendingField = "pendingStart" | "pendingRecall";

/**
 * Set (or append to, or clear) deferred context atomically. `computedAt` drops recall that was
 * computed before the turn ended (a slow prompt hook finishing after Stop).
 */
export function setPending(base: SessionState, field: PendingField, text: string | undefined, append = false, computedAt?: number): void {
  withLock(
    base.harness,
    base.sessionId,
    () => {
      const onDisk = readJson<SessionState>(stateFile(base.harness, base.sessionId));
      if (!onDisk && fromDisk.has(base)) return; // revoked meanwhile: never rebuild it
      if (onDisk && fromDisk.has(base) && onDisk.generation !== base.generation) return; // replaced meanwhile
      const latest = onDisk ?? { ...base };
      if (text !== undefined && computedAt !== undefined && (latest.turnEndedAt ?? 0) > computedAt) return;
      if (latest.account && base.account && latest.account !== base.account) return;
      latest[field] = text === undefined ? undefined : append && latest[field] ? `${latest[field]}\n\n${text}` : text;
      latest.lastSeen = Date.now();
      writeJson(stateFile(base.harness, base.sessionId), latest);
    },
    undefined,
  );
}

/** Mark the end of a turn: pending recall from this turn expires. */
export function endTurn(base: SessionState): void {
  withLock(
    base.harness,
    base.sessionId,
    () => {
      const onDisk = readJson<SessionState>(stateFile(base.harness, base.sessionId));
      if (!onDisk && fromDisk.has(base)) return; // revoked meanwhile: never rebuild it
      if (onDisk && fromDisk.has(base) && onDisk.generation !== base.generation) return; // replaced meanwhile
      const latest = onDisk ?? { ...base };
      latest.pendingRecall = undefined;
      latest.turnEndedAt = Date.now();
      writeJson(stateFile(base.harness, base.sessionId), latest);
    },
    undefined,
  );
  base.turnEndedAt = Date.now();
}

/** Take all deferred context exactly once (parallel post-tool hooks cannot both deliver it). */
export function takePending(base: SessionState): string {
  return withLock(base.harness, base.sessionId, () => {
    const latest = readJson<SessionState>(stateFile(base.harness, base.sessionId));
    if (!latest) return "";
    if (!latest.account || !base.account || latest.account !== base.account) return "";
    // Checked on the latest state, under the lock: another hook may have just marked the session.
    if (latest.automated || latest.helper || latest.blocked) return "";
    const text = [latest.pendingStart, latest.pendingRecall].filter(Boolean).join("\n\n");
    if (!text) return "";
    latest.pendingStart = undefined;
    latest.pendingRecall = undefined;
    writeJson(stateFile(base.harness, base.sessionId), latest);
    return text;
  }, "");
}

const ownerFile = (harness: string, sessionId: string) => join(paths.sessions(), "owners", `${harness}-${safe(sessionId)}`);

/** Owner-less "seen from a fresh start" record (signed out at the start), so a restart before sign-in can still claim it. */
/** `where`: the location the session was verified in (strict hosts only trust it there). */
export function markSeen(harness: string, sessionId: string, where = ""): void {
  try {
    mkdirSync(join(paths.sessions(), "owners"), { recursive: true, mode: 0o700 });
    writeFileSync(`${ownerFile(harness, sessionId)}.seen`, `seen\n${where}`, { mode: 0o600 });
  } catch {
    // Best effort: without it a restart before sign-in fails closed (no upload).
  }
}

/** Durable checkpoint of messages a strict host already checked for a session (keys, with repeats). */
/** `where`: the location the checks ran in; the checkpoint only counts there. */
export function saveChecked(harness: string, sessionId: string, keys: string[], where = ""): boolean {
  return writeOwnerJson(`${ownerFile(harness, sessionId)}.checked`, { where, keys });
}

/** Prompt admissions (host message ids) recorded in a location, so a prompt delivered after a restart still counts. */
export function saveAdmitted(harness: string, sessionId: string, where: string, ids: string[]): boolean {
  return writeOwnerJson(`${ownerFile(harness, sessionId)}.admitted`, { where, ids });
}

export function loadAdmitted(harness: string, sessionId: string): { where: string; ids: string[] } | null {
  const raw = readJson<{ where?: unknown; ids?: unknown }>(`${ownerFile(harness, sessionId)}.admitted`);
  if (!raw || typeof raw.where !== "string" || !Array.isArray(raw.ids)) return null;
  return { where: raw.where, ids: raw.ids.filter((v): v is string => typeof v === "string") };
}

function writeOwnerJson(file: string, data: unknown): boolean {
  try {
    mkdirSync(join(paths.sessions(), "owners"), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    return false; // without it a restart treats the history as unproven (no upload)
  }
}

export function loadChecked(harness: string, sessionId: string, where = ""): string[] | null {
  const raw = readJson<{ where?: unknown; keys?: unknown }>(`${ownerFile(harness, sessionId)}.checked`);
  if (!raw || raw.where !== where || !Array.isArray(raw.keys)) return null;
  return raw.keys.filter((k): k is string => typeof k === "string");
}

/** Drop the "seen fresh" proof (needs no space): the session must re-prove a fresh start, which a restarted multi-turn history can't. */
export function dropSeen(harness: string, sessionId: string): void {
  rmSync(`${ownerFile(harness, sessionId)}.seen`, { force: true });
}

export function isSeen(harness: string, sessionId: string): boolean {
  return seenWhere(harness, sessionId) !== null;
}

/** Location recorded with the "seen fresh" proof ("" when none was recorded), or null without a proof. */
export function seenWhere(harness: string, sessionId: string): string | null {
  try {
    return readFileSync(`${ownerFile(harness, sessionId)}.seen`, "utf8").split("\n")[1]?.trim() ?? "";
  } catch {
    return null;
  }
}

/**
 * Revoke a session after a failed opt-out write: state and owner record go, under the state lock so no
 * concurrent writer can put a stale copy back (writers skip states that vanished since they read them).
 */
export function revokeSession(harness: string, sessionId: string): void {
  // Writers hold the lock for milliseconds. If it can't be had within 4 s (inside every hook's deadline),
  // either the lock can't be created at all (storage full: then writers can't take it either, so none can
  // write) or its holder died; deleting without it is then safe.
  const deleted = withLock(
    harness,
    sessionId,
    () => {
      rmSync(stateFile(harness, sessionId), { force: true });
      dropOwner(harness, sessionId);
      return true;
    },
    false,
    4000,
  );
  if (!deleted) {
    rmSync(stateFile(harness, sessionId), { force: true });
    dropOwner(harness, sessionId);
  }
}

function readOwner(harness: string, sessionId: string): string | null {
  try {
    return readFileSync(ownerFile(harness, sessionId), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Forget a session's owner record (frees space; the session can then never be claimed without a fresh start). */
export function dropOwner(harness: string, sessionId: string): void {
  rmSync(ownerFile(harness, sessionId), { force: true });
  rmSync(`${ownerFile(harness, sessionId)}.seen`, { force: true });
}

/**
 * Atomically claim (or read) the durable owner of a native session id. The first claim wins via an
 * exclusive create, so concurrent or restarted processes always agree. Returns null when no owner can
 * be established (signed out, or the store is unwritable) — callers must not upload in that case.
 * Owner records are kept for a year, longer than any host keeps a resumable transcript.
 */
export function claimOwner(harness: string, sessionId: string, account: string | null): string | null {
  const file = ownerFile(harness, sessionId);
  if (isDenied(harness, sessionId)) {
    try {
      return readFileSync(file, "utf8").trim() || null;
    } catch {
      return null; // denied (owner record may have become the marker): never claim anew
    }
  }
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    // Not claimed yet.
  }
  if (!account) return null;
  try {
    mkdirSync(join(paths.sessions(), "owners"), { recursive: true, mode: 0o700 });
    writeFileSync(file, account, { flag: "wx", mode: 0o600 });
    return account;
  } catch {
    try {
      return readFileSync(file, "utf8").trim() || null; // another process won the race
    } catch {
      return null;
    }
  }
}

/**
 * Durable opt-out marker for a native session id (kept with the owner records for a year): once any
 * turn ran with capture off, nothing from this session is ever uploaded, even after restarts or pruning.
 */
export function markDenied(harness: string, sessionId: string): boolean {
  const owner = ownerFile(harness, sessionId);
  try {
    mkdirSync(join(paths.sessions(), "owners"), { recursive: true, mode: 0o700 });
    writeFileSync(`${owner}.denied`, "denied\n", { mode: 0o600 });
    return true;
  } catch {
    // Disk full or unwritable: renaming the owner record into the marker needs no new space.
    try {
      renameSync(owner, `${owner}.denied`);
      return true;
    } catch {
      return false;
    }
  }
}

export function isDenied(harness: string, sessionId: string): boolean {
  try {
    statSync(`${ownerFile(harness, sessionId)}.denied`);
    return true;
  } catch {
    return false;
  }
}

/** Local transcript for harnesses that do not expose one (Grok, Devin): prompts + replies from hooks. */
export function appendLog(harness: string, sessionId: string, message: TranscriptMessage): void {
  mkdirSync(paths.sessions(), { recursive: true, mode: 0o700 });
  appendFileSync(logFile(harness, sessionId), `${JSON.stringify(message)}\n`, { mode: 0o600 });
}

export function readLog(harness: string, sessionId: string): TranscriptMessage[] {
  try {
    return readFileSync(logFile(harness, sessionId), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as TranscriptMessage);
  } catch {
    return [];
  }
}

/** Sessions that were never finalized and have been idle longer than `idleMs`. */
export function staleSessions(idleMs: number): SessionState[] {
  let files: string[] = [];
  try {
    files = readdirSync(paths.sessions()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: SessionState[] = [];
  const now = Date.now();
  for (const f of files) {
    const s = readJson<SessionState>(join(paths.sessions(), f));
    if (s) fromDisk.add(s);
    if (s && !s.finalized && now - s.lastSeen > idleMs) out.push(s);
  }
  return out.sort((a, b) => b.lastSeen - a.lastSeen);
}

/** Delete session files older than `maxAgeMs`. */
export function pruneSessions(maxAgeMs = 14 * 24 * 60 * 60_000): void {
  const now = Date.now();
  try {
    for (const f of readdirSync(paths.sessions())) {
      if (f === "owners") continue;
      const file = join(paths.sessions(), f);
      if (now - statSync(file).mtimeMs > maxAgeMs) rmSync(file, { force: true });
    }
  } catch {
    // Nothing to prune.
  }
  try {
    const dir = join(paths.sessions(), "owners");
    for (const f of readdirSync(dir)) {
      const file = join(dir, f);
      if (now - statSync(file).mtimeMs > 365 * 24 * 60 * 60_000) rmSync(file, { force: true });
    }
  } catch {
    // No owner records.
  }
}

/** A final upload an in-process plugin could not finish before exit (retried by the next process). */
export interface PendingFinal {
  /** Random per save: a replay only updates or removes the record it read. */
  generation: string;
  client: string;
  sessionId: string;
  account: string;
  project?: string;
  workspace: string;
  /** Host location (directory) the session ran in; replay only there. */
  location?: string;
  /** The plugin's own switches (e.g. OpenClaw autoCapture); they can only turn capture off. */
  plugin?: { enabled?: boolean; capture?: boolean };
  /** The plugin had verified the session as eligible for capture (e.g. not a sub-agent) when this was saved. */
  eligible?: boolean;
  /** It was a sub-agent session (captured because the plugin allowed sub-agents at the time). */
  subagent?: boolean;
  acked: number;
  messages: TranscriptMessage[];
  savedAt: number;
}

const pendingDir = () => join(paths.sessions(), "pending");
const pendingFile = (client: string, sessionId: string) => join(pendingDir(), `${client}-${safe(sessionId)}.json`);

export function savePendingFinal(p: PendingFinal): void {
  const file = pendingFile(p.client, p.sessionId);
  // New saves take the record's lock too, so they never interleave with a conditional update or delete.
  try {
    mkdirSync(pendingDir(), { recursive: true, mode: 0o700 });
  } catch {
    return;
  }
  lockedOn(`${file}.lock`, () => writePending(p), undefined);
}

function writePending(p: PendingFinal): void {
  try {
    mkdirSync(pendingDir(), { recursive: true, mode: 0o700 });
    const file = pendingFile(p.client, p.sessionId);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Best effort.
  }
}

export function dropPendingFinal(client: string, sessionId: string, generation?: string): void {
  const file = pendingFile(client, sessionId);
  // Check and delete atomically under the record's lock: a newer save is never removed.
  lockedOn(
    `${file}.lock`,
    () => {
      if (generation !== undefined && readJson<PendingFinal>(file)?.generation !== generation) return;
      rmSync(file, { force: true });
    },
    undefined,
  );
}

/** Replace a pending record only if it is still the generation the caller read (atomic). */
export function updatePendingFinal(p: PendingFinal): void {
  const file = pendingFile(p.client, p.sessionId);
  lockedOn(
    `${file}.lock`,
    () => {
      if (readJson<PendingFinal>(file)?.generation === p.generation) writePending(p);
    },
    undefined,
  );
}

/** Current generation of a pending record (undefined when none). */
export function pendingGeneration(client: string, sessionId: string): string | undefined {
  return readJson<PendingFinal>(pendingFile(client, sessionId))?.generation;
}

export function listPendingFinals(client: string): PendingFinal[] {
  let files: string[] = [];
  try {
    files = readdirSync(pendingDir()).filter((f) => f.startsWith(`${client}-`) && f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: PendingFinal[] = [];
  for (const f of files) {
    const file = join(pendingDir(), f);
    const p = readJson<PendingFinal>(file);
    if (p && p.client === client && Array.isArray(p.messages)) out.push(p);
    else if (existsSync(file)) {
      // Unreadable: re-check under the record's lock so a snapshot saved meanwhile is never removed.
      lockedOn(
        `${file}.lock`,
        () => {
          const again = readJson<PendingFinal>(file);
          if (existsSync(file) && !(again && Array.isArray(again.messages))) rmSync(file, { force: true });
        },
        undefined,
      );
    }
  }
  return out;
}
