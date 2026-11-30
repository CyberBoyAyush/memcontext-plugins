import { MemoryRuntime, mcpUrl, withTimeout, type TranscriptMessage } from "@memcontext/plugin-core";
import { hasMemcontextServer, loadSkills, MCP_NAME, parseOptions, transcriptFromV2, TranscriptLog } from "./shared.js";
import type { V2Cleanup, V2Context, V2Event, V2SessionMessage } from "./types.js";

/**
 * OpenCode V2 server plugin (https://opencode.ai/docs/build/plugins/server.md).
 * - session.hook("prompt"): start prompt-time recall without delaying admission
 * - session.hook("context"): add the session block + this turn's recall to `system` for every agent-loop call
 * - session.hook("compaction"): add memory to the checkpoint summary request, capture final
 * - event.subscribe: execution.succeeded -> capture, compaction.ended -> handoff, deleted -> finalize
 * - mcp.transform / skill.transform: remote MCP server + bundled skills
 */
export async function setupV2(ctx: V2Context): Promise<V2Cleanup> {
  const options = parseOptions(ctx.options);
  const rt = new MemoryRuntime({ client: options.client ?? "opencode", cwd: ctx.location.directory, project: options.project, settings: options.settings, strictTurns: true, storeAs: "opencode" });
  const pendingRecall = new Map<string, Promise<string>>();
  const turnRecall = new Map<string, string>();
  const logs = new Map<string, TranscriptLog>();
  // Sessions this instance's own hooks saw. Shared V2 servers can deliver events from other locations, whose
  // capture policy this runtime doesn't hold, so events for any other session are ignored.
  const mine = new Set<string>();
  // Events run in order per session, on independent chains: one session's host read never delays another's.
  const chains = new Map<string, Promise<void>>();
  // Item type of each inbox entry (from session.inbox.enqueued), consulted when it's delivered.
  const inboxTypes = new Map<string, string>();
  // Canonical prompt text by message id (the admitted item from session.inbox.enqueued, after every prompt
  // hook ran), saved into the transcript when its delivery is confirmed, so a compaction published right after
  // can't drop the prompt from what is uploaded.
  const promptTexts = new Map<string, string>();
  // Reply text by assistant message id and part ordinal (session.text.ended), merged into the transcript only
  // for replies whose step was bound here, so a compaction published between steps can't drop a reply.
  const replyTexts = new Map<string, { session: string; parts: string[] }>();
  const mergeReplies = (sessionID: string) => {
    for (const [aid, r] of replyTexts) {
      if (r.session !== sessionID || !rt.isChecked(sessionID, `assistant#${aid}`)) continue;
      const content = r.parts.filter((t) => t && t.trim()).join("\n").trim();
      let log = logs.get(sessionID);
      if (!log) logs.set(sessionID, (log = new TranscriptLog()));
      // Event text fills in a reply never read, or one read while it was still streaming (shorter).
      if (!content || (log.get(aid)?.content.length ?? -1) >= content.length) continue;
      log.merge([{ id: aid, role: "assistant", content }]);
    }
  };
  const controller = new AbortController();

  /**
   * The session's transcript as seen by this process (accumulated across loads), or null when the history
   * fails validation (nothing may be uploaded or authorized from it). `pendingRow`: a compaction row whose
   * publication is being authorized right now (not yet a deny).
   */
  const validated = async (sessionID: string, pendingRow?: string, boundary?: string, snapshot?: readonly V2SessionMessage[]): Promise<TranscriptMessage[] | null> => {
    const all = snapshot ?? (await ctx.session.context({ sessionID }));
    // `boundary`: check only what precedes that compaction row (what its summary and retained tail cover).
    const cut = boundary ? all.findIndex((m) => m.id === boundary) : -1;
    const messages = cut >= 0 ? all.slice(0, cut) : all;
    // Deliveries without an admission that turn out not to be user messages are harmless.
    for (const m of all) if (m.type !== "user") rt.resolveDelivery(sessionID, m.id);
    // A session that was ever moved between locations holds turns from places this instance couldn't check
    // (OpenCode records each move as a "location-switched" message): it never uploads again.
    if (messages.some((m) => m.type === "location-switched")) {
      rt.deny(sessionID);
      return null;
    }
    // A compaction this process didn't watch start (e.g. while the plugin was off) may summarize turns
    // nobody could check, and later replies can repeat them: the session never uploads then.
    // Only completed compactions summarize (and replace) turns; running or failed ones carry nothing.
    for (const m of messages) {
      if (m.type === "compaction" && "status" in m && m.status === "completed" && m.id !== pendingRow && !rt.isChecked(sessionID, `compaction#${m.id}`)) {
        // Published from a precompute our hook authorized, before its started/ended events were handled:
        // undecided for now (nothing uploads), bound or denied when those events arrive.
        if (rt.hasPrecompute(sessionID)) return null;
        rt.admitMarker(sessionID, `compaction#${m.id}`); // denies
        return null;
      }
      // Attachment-only prompts carry no text (so they're not in the transcript) but reach the model and
      // compaction summaries: their delivery must still have been confirmed here, or nothing uploads yet.
      if (m.type === "user" && !("text" in m && typeof m.text === "string" && m.text.trim()) && !rt.isChecked(sessionID, `user#${m.id}`)) return null;
    }
    let log = logs.get(sessionID);
    if (!log) logs.set(sessionID, (log = new TranscriptLog()));
    log.merge(transcriptFromV2(messages));
    mergeReplies(sessionID);
    return log.merge([]);
  };
  const load = async (sessionID: string): Promise<TranscriptMessage[]> => (await validated(sessionID)) ?? [];

  // Each registration is optional: an older or newer host without one keeps the rest working.
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      console.warn(`[memcontext] ${what} unavailable: ${(error as Error).message}`);
    }
  };

  if (options.mcp) {
    await attempt("mcp.transform", () =>
      ctx.mcp.transform((editor) => {
        if (!hasMemcontextServer(editor.list())) editor.set(MCP_NAME, { type: "remote", url: mcpUrl() });
      }),
    );
  }

  if (options.skills) {
    const skills = loadSkills();
    await attempt("skill.transform", () =>
      ctx.skill.transform((editor) => {
        for (const s of skills) {
          if (!editor.get(s.name)) editor.add({ id: s.name, name: s.name, description: s.description, path: s.path, content: s.content });
        }
      }),
    );
  }

  await attempt("prompt hook", () =>
    ctx.session.hook("prompt", (event) => {
      mine.add(event.sessionID);
      void rt.sessionStart(event.sessionID);
      pendingRecall.set(event.sessionID, rt.recall(event.sessionID, event.prompt.text, event.messageID));
    }),
  );

  await attempt("context hook", () =>
    ctx.session.hook("context", async (event) => {
      const id = event.sessionID;
      mine.add(id);
      rt.noteStep(id); // one model step runs here (credits one reply; denies the session where capture is off)
      // Cached recall belongs to the account that fetched it: drop it after logout or a switch.
      if (!rt.activeFor(id)) {
        pendingRecall.delete(id);
        turnRecall.delete(id);
      }
      const start = await withTimeout(rt.sessionStart(id), 8000, "");
      const pending = pendingRecall.get(id);
      if (pending) {
        pendingRecall.delete(id);
        turnRecall.set(id, await withTimeout(pending, rt.settings.recallTimeoutMs + 500, ""));
      }
      // Recheck after the awaits: nothing from a previous account is injected.
      if (!rt.activeFor(id)) {
        turnRecall.delete(id);
        return;
      }
      if (start) event.system.push({ type: "text", text: start });
      const recall = turnRecall.get(id);
      if (recall) event.system.push({ type: "text", text: recall });
    }),
  );

  await attempt("compaction hook", () =>
    ctx.session.hook("compaction", async (event) => {
      const id = event.sessionID;
      mine.add(id);
      rt.noteStep(id, false); // the summary isn't part of the transcript: consent check only, no credit
      // Deliveries and steps already announced for this session are applied first (their proofs count).
      await withTimeout(chains.get(id) ?? Promise.resolve(), 2000, undefined);
      // Authorize from a local check of the history it summarizes (no network in the way), then upload.
      const [extra, messages] = await Promise.all([rt.compactionContext(id), withTimeout(validated(id), 3000, null)]);
      const checked = messages !== null && rt.checkLocal(id, messages);
      if (messages) {
        rt.remember(id, messages); // unload can save it even while earlier uploads are still queued
        void rt.capture(id, messages, true);
      }
      // Bind it by id (its running row exists now) if the history passed.
      await ctx.session
        .context({ sessionID: id })
        .then((rows) => {
          for (const m of rows) if (m.type !== "user") rt.resolveDelivery(id, m.id);
          const running = rows.filter((m) => m.type === "compaction" && "status" in m && m.status === "running");
          const ok = checked && !rt.hasUnresolvedDelivery(id);
          if (ok) for (const m of running) rt.markChecked(id, `compaction#${m.id}`);
          // Background precompute (no row yet): a credit only from a passing check, bound at publication.
          if (ok && !running.length) rt.notePrecompaction(id);
        })
        .catch(() => undefined);
      // Recheck right before injecting: the account may have changed while both operations ran.
      if (extra && rt.activeFor(id)) event.system.push({ type: "text", text: extra });
    }),
  );

  const onEvent = async (event: V2Event) => {
    const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
    const id = typeof data.sessionID === "string" ? data.sessionID : undefined;
    if (!id) return;
    // After a restart the inbox delivers a queued prompt before any hook here has seen the session: an
    // admission made in this location for that exact message makes the session ours.
    if (event.type === "session.inbox.delivered" && !mine.has(id) && typeof data.inboxID === "string") {
      const where = event.location?.directory;
      if ((!where || where === ctx.location.directory) && rt.hasAdmission(id, data.inboxID)) mine.add(id);
    }
    if (!mine.has(id)) return;
    if (event.type === "session.moved") {
      rt.deny(id); // see load(): a moved session never uploads again (whatever location the event names)
      return;
    }
    // When the event names its location, it must be this instance's.
    const where = typeof data.directory === "string" ? data.directory : event.location?.directory;
    if (where && where !== ctx.location.directory) return;
    if (event.type === "session.inbox.enqueued") {
      const item = data.item && typeof data.item === "object" ? (data.item as Record<string, unknown>) : {};
      if (typeof data.inboxID === "string" && typeof item.type === "string") {
        inboxTypes.set(data.inboxID, item.type);
        const payload = item.payload && typeof item.payload === "object" ? (item.payload as Record<string, unknown>) : {};
        // Same exclusion as stored rows: messages MemContext itself injected are never part of the transcript.
        const meta = (payload.metadata ?? item.metadata) as Record<string, unknown> | undefined;
        if (item.type === "user" && typeof payload.text === "string" && !(meta && typeof meta === "object" && meta.memcontext)) promptTexts.set(data.inboxID, payload.text);
      }
    } else if (event.type === "session.inbox.delivered") {
      // inboxID is the stored user message id (= the prompt hook's messageID): an admission made here counts
      // once its delivery is observed here with capture on.
      const kind = typeof data.inboxID === "string" ? inboxTypes.get(data.inboxID) : undefined;
      if (typeof data.inboxID === "string") inboxTypes.delete(data.inboxID);
      // Synthetic notices and /compact items (known from session.inbox.enqueued) aren't user messages.
      if (kind === "synthetic" || kind === "compaction") {
        // nothing to confirm
      } else if (typeof data.inboxID === "string" && rt.confirmDelivered(id, data.inboxID)) {
        const text = promptTexts.get(data.inboxID)?.trim();
        promptTexts.delete(data.inboxID);
        if (text) {
          let log = logs.get(id);
          if (!log) logs.set(id, (log = new TranscriptLog()));
          log.merge([{ id: data.inboxID, role: "user", content: text }]);
        }
      } else if (typeof data.inboxID === "string") {
        // Not a prompt admitted here. OpenCode projects the delivered row before announcing it, so read it now:
        // a synthetic notice or a /compact item is harmless; a user row (or one we can't see) stays unresolved.
        const inboxID = data.inboxID;
        const rows = await withTimeout(ctx.session.context({ sessionID: id }), 3000, null).catch(() => null);
        const row = rows?.find((m) => m.id === inboxID);
        if (!row || row.type === "user") rt.noteUnmatchedDelivery(id, inboxID);
      }
    } else if (event.type === "session.compaction.started") {
      // A manual /compact's input item is the compaction itself, not a user message.
      if (typeof data.inputID === "string") rt.resolveDelivery(id, data.inputID);
      // Row id: the manual /compact input id, else derived from the event id (OpenCode's projection). Either
      // kind may reuse a background precompute without rerunning our hook; a credit from a passing hook check
      // covers it only if the history up to the row still passes.
      const rowId = typeof data.inputID === "string" ? data.inputID : event.id?.replace(/^evt_/, "msg_");
      if (rowId && rt.hasPrecompute(id)) {
        const rows = await withTimeout(ctx.session.context({ sessionID: id }), 3000, null).catch(() => null);
        const row = rows?.find((m) => m.id === rowId);
        let ok = false;
        if (row && "status" in row && row.status === "running") {
          // Not published yet: the real pre-compaction history is visible; check it up to the row.
          const before = await withTimeout(validated(id, rowId, rowId, rows ?? undefined), 3000, null);
          ok = before !== null && rt.checkLocal(id, before);
        } else {
          // Already published (the view now starts at the row): rely on the checks of every turn that finished
          // before it, which ran earlier in this session's event chain.
          ok = rt.isProven(id);
        }
        if (ok && !rt.hasUnresolvedDelivery(id)) rt.noteCompactionStarted(id, rowId);
        else rt.clearPrecompute(id);
      }
    } else if (event.type === "session.compaction.failed") {
      rt.noteCompactionEnded(id, false);
    } else if (event.type === "session.text.ended") {
      const aid = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : undefined;
      if (aid && ordinal !== undefined && typeof data.text === "string") {
        const r = replyTexts.get(aid) ?? { session: id, parts: [] };
        r.parts[ordinal] = data.text;
        replyTexts.set(aid, r);
        mergeReplies(id);
      }
    } else if (event.type === "session.step.started") {
      // The id of the reply this step writes; paired with our own context hook it covers that exact reply.
      if (typeof data.assistantMessageID === "string") rt.noteStepEvent(id, data.assistantMessageID);
    } else if (event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted" || event.type === "session.execution.failed") {
      // Read (and check) the finished turn right away, so a compaction published right after it can't hide a
      // turn this process never looked at; the upload itself stays debounced.
      const now = await withTimeout(rt.trackLoad(id, validated(id)), 3000, null);
      if (now) {
        rt.remember(id, now);
        rt.checkLocal(id, now);
      }
      rt.scheduleCapture(id, () => load(id), options.captureDelayMs);
    } else if (event.type === "session.compaction.ended") {
      rt.noteCompactionEnded(id, true);
      turnRecall.delete(id);
      // Off the event loop (step events keep flowing), and only after the history passes the compaction check.
      const text = typeof data.text === "string" ? data.text : undefined;
      void validated(id)
        .then((messages) => (messages ? rt.compacted(id, text) : undefined))
        .catch(() => undefined);
    } else if (event.type === "session.deleted") {
      pendingRecall.delete(id);
      turnRecall.delete(id);
      logs.delete(id);
      for (const [aid, r] of replyTexts) if (r.session === id) replyTexts.delete(aid);
      mine.delete(id);
      void rt.end(id); // off the event loop: later events (deliveries) are handled at once
    }
  };

  const dispatch = (event: V2Event) => {
    const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
    const key = typeof data.sessionID === "string" ? data.sessionID : "";
    const next = (chains.get(key) ?? Promise.resolve()).then(() => onEvent(event)).catch(() => undefined);
    chains.set(key, next);
    void next.then(() => {
      if (chains.get(key) === next) chains.delete(key);
    });
  };

  void (async () => {
    try {
      const stream = ctx.event.subscribe({ types: ["session.text.ended", "session.inbox.enqueued", "session.inbox.delivered", "session.execution.interrupted", "session.execution.failed", "session.compaction.started", "session.compaction.failed", "session.step.started", "session.execution.succeeded", "session.compaction.ended", "session.moved", "session.deleted"], signal: controller.signal });
      for await (const event of stream) dispatch(event);
    } catch {
      // Stream closed (unload) or unsupported.
    }
  })();

  return async () => {
    controller.abort();
    rt.beginUnload(); // no uploads or new authorizations while draining
    // Let already-received events (a finished turn's read) settle briefly, then save locally.
    await withTimeout(Promise.all([...chains.values()]).then(() => undefined), 500, undefined);
    // Everything this process has verified (incl. reply text recovered from events) is handed to the runtime
    // before saving, so a reply only this process still knows isn't lost.
    // Only after the full history check passes (bounded); otherwise the last validated snapshot is kept.
    await Promise.all(
      [...logs.keys()].map(async (sid) => {
        const all = await withTimeout(validated(sid), 400, null);
        if (all?.length) rt.remember(sid, all);
      }),
    );
    // No uploads during unload (it may be a reload with capture now off): unsent work stays on disk and the
    // next runtime replays it under its own, current policy.
    await rt.persistAll();
    rt.dispose();
  };
}
